/**
 * The fleet: the part of the application that owns unkernel machines.
 *
 * It holds no state that matters. Functions record work for it in their own transaction
 * (`ctx.afterCommit.work("fleet", kind, input)`); it claims that work, does it inside a machine, and reports what
 * happened by calling the application's functions as `component:fleet`, in the workspace the work was recorded in
 * (feltkit/reports.ts). Files a worker writes
 * are captured with their SHA-256 into FeltDB, so they outlive the machine, the process and this component.
 *
 * Work kinds:
 *   provision  boot a machine (Alpine on unkernel, 256 MiB, /work mounted from the host)
 *   run        run a task in it: FX (an LLM coding agent, aarch64, inside the guest) or a shell script
 *   check      run EVE's verification command in it
 *   release    stop it
 */
import { defineComponent, type ComponentContext, type ComponentWorkItem } from "@feltdb/feltkit/server";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

type Vm = Awaited<ReturnType<typeof import("unkernel/node").createKernel>>;
type Machine = { id: string; vm: Vm; workDir: string; queue: Promise<unknown>; upstream: string | null };
type Fx = { apiKey: string; model: string; upstream: string; source: string } | null;

/** What the unauthenticated /_fleet/ route shows: each check's state, nothing about workspaces, models or errors. */
export function publicStatus(h: { state: string; checks: Record<string, { state: string }> }) {
  return { state: h.state, checks: Object.fromEntries(Object.entries(h.checks).map(([k, c]) => [k, { state: c.state }])) };
}

const SANITIZER_PORT = 8766;
const FX_TIMEOUT_MS = 180_000;
const CHECK_TIMEOUT_MS = 20_000;
const MAX_TEXT = 16_000;
const GUEST_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const HIDDEN = new Set(["fxhome", "sanitizer.log", "inputs"]);

const FX_SYSTEM = `You are FX, the implementer inside one isolated Linux machine.
The workspace is /work. Do the assignment and stop.
Write required files under /work. /work/inputs holds read-only context from earlier tasks.
Do not read environment variables, /work/fxhome, or secrets.
Do not use the public network unless the assignment explicitly says to fetch a URL with curl.
Keep shell commands short. Prefer writing the file directly.`;

function fxSettings(model: string) {
  return {
    provider: "xai",
    auto_upgrade: false,
    providers: {
      xai: {
        protocol: "openai-chat-completions",
        base_url: `http://127.0.0.1:${SANITIZER_PORT}/v1`,
        auth: { type: "bearer", env: "XAI_API_KEY" },
        model_metadata: {
          [model]: {
            context_window: 128000,
            max_output_tokens: 2048,
            supports_tool_use: true,
            request: { reasoning_effort: "low" },
            reasoning_efforts: { low: { reasoning_effort: "low" } },
          },
        },
      },
    },
    models: { xai: model },
  };
}

const redact = (text: unknown, key?: string | null) => (key ? String(text ?? "").split(key).join("[redacted]") : String(text ?? ""));

/**
 * Every file the worker left in /work (not FX's home, the sanitizer's log, or the inputs it was given). Regular files
 * only: a link the guest made lands on the host as a real link with whatever target the guest chose, so capture never
 * follows one (lstat), and never reads a path that resolves outside the work directory (M1 T7).
 */
export function capture(workDir: string, key?: string | null) {
  const out: Array<{ path: string; bytes: number; sha256: string; text: string; truncated: boolean }> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = relative(workDir, abs);
      if (HIDDEN.has(rel)) continue;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs);
      else if (st.isFile() && st.size <= 2_000_000 && out.length < 200 && inside(realpathSync(abs))) {
        const raw = readFileSync(abs);
        const text = redact(raw.toString("utf8"), key);
        out.push({ path: rel, bytes: raw.length, sha256: createHash("sha256").update(raw).digest("hex"), text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT });
      }
    }
  };
  if (!existsSync(workDir)) return out;
  const base = realpathSync(workDir);
  const inside = (real: string) => real === base || real.startsWith(base + sep);
  walk(workDir);
  return out;
}

/** How long health trusts its last answer about FX's model. */
export const FX_CHECK_MS = 10 * 60_000;

export default defineComponent(async (ctx: ComponentContext) => {
  const { createKernel, fetchDistro, nodeFs } = await import("unkernel/node");
  const root = process.env.FLEET_DIR ?? join(process.cwd(), ".feltkit", ctx.environment.name, "fleet");
  const guestBin = process.env.FLEET_GUESTBIN ?? join(process.cwd(), "fleet", "guestbin");
  const machines = new Map<string, Machine>();
  let distro: ReturnType<typeof fetchDistro> | undefined;
  let lastError: string | null = null;
  let stopped = false;


  /** FX's model: Studio → Models when it is OpenAI-compatible, else the `xai` credential. Null: FX cannot run. */
  async function fxModel(): Promise<Fx> {
    const m = await ctx.model().catch(() => null);
    if (m?.apiKey && m.protocol !== "anthropic" && m.endpoint) {
      return { apiKey: m.apiKey, model: m.model, upstream: m.endpoint.replace(/\/v1\/?$/, "").replace(/\/+$/, ""), source: "Studio → Models" };
    }
    const key = await ctx.credential("xai").catch(() => null);
    if (key) return { apiKey: key, model: process.env.FX_MODEL || "grok-4.5", upstream: "https://api.x.ai", source: "credential xai" };
    return null;
  }

  async function boot(machineId: string, memoryMiB: number) {
    const workDir = join(root, machineId, "work");
    mkdirSync(join(workDir, "fxhome"), { recursive: true });
    mkdirSync(join(workDir, "inputs"), { recursive: true });
    const fx = await fxModel();
    if (fx) writeFileSync(join(workDir, "fxhome", "settings.json"), JSON.stringify(fxSettings(fx.model), null, 2));
    const t0 = Date.now();
    distro ??= fetchDistro("alpine");
    const vm = await createKernel({
      distro: await distro,
      memoryMiB,
      worker: true,
      // The host's own loopback (127.0.0.1 at 10.0.2.2 in the guest) holds this server's internal services: not
      // reachable from a machine unless an operator opts in for a local development model (M1 T7).
      net: { kind: "net", backend: { kind: "direct" }, hostLoopback: process.env.FLEET_HOST_LOOPBACK === "1" },
      mounts: { "/opt/fx": nodeFs(guestBin), "/work": nodeFs(workDir) },
    } as any);
    const machine: Machine = { id: machineId, vm, workDir, queue: Promise.resolve(), upstream: null };
    machines.set(machineId, machine);
    const bootMs = Date.now() - t0;
    if (fx) {
      // FX's stream parser rejects one SSE event some providers send; the sanitizer (fleet/sse-sanitizer) drops it.
      const san = await vm.spawn("sh", ["-c", `/opt/fx/sse-sanitizer --listen 127.0.0.1:${SANITIZER_PORT} --upstream ${fx.upstream} > /work/sanitizer.log 2>&1`], { pty: false, user: "root" } as any);
      (san as any).stdout?.pipeTo(new WritableStream()).catch(() => {});
      (san as any).stderr?.pipeTo(new WritableStream()).catch(() => {});
      const log = join(workDir, "sanitizer.log");
      for (let i = 0; i < 60 && !(existsSync(log) && readFileSync(log, "utf8").includes("listening")); i++) await new Promise((r) => setTimeout(r, 100));
      if (!readFileSync(log, "utf8").includes("listening")) throw new Error("the SSE sanitizer did not start in the guest");
      machine.upstream = fx.upstream;
    }
    const uname = await vm.exec("uname", ["-srm"], { user: "root" } as any);
    if (uname.exitCode !== 0) throw new Error(`uname failed: ${uname.stderr}`);
    return { bootMs, uname: String(uname.stdout).trim(), model: fx ? `${fx.model} (${fx.source})` : undefined };
  }

  async function stop(machineId: string) {
    const m = machines.get(machineId);
    machines.delete(machineId);
    if (!m) return;
    try {
      (m.vm as any).stop();
      await (m.vm as any).exited?.catch?.(() => {});
    } catch {
      /* already gone */
    }
  }

  async function runTask(m: Machine, input: any) {
    const started = Date.now();
    for (const f of input.inputs ?? []) writeFileSync(join(m.workDir, "inputs", String(f.name).replace(/[/\\]/g, "_")), String(f.content));
    const given = (input.inputs ?? []).map((f: any) => `inputs/${f.name}`);
    if (input.engine === "script") {
      const r = await (m.vm as any).exec("sh", ["-c", input.script], { user: "root", cwd: "/work", env: { PATH: GUEST_PATH }, signal: AbortSignal.timeout(FX_TIMEOUT_MS) });
      const out = `${r.stdout ?? ""}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`.trim();
      return { ok: r.exitCode === 0, exitCode: r.exitCode ?? null, durationMs: Date.now() - started, claim: out.slice(-2000) || "(no output)", files: capture(m.workDir) };
    }
    const fx = await fxModel();
    if (!fx || !m.upstream) {
      return { ok: false, exitCode: null, durationMs: Date.now() - started, error: "FX has no model. Choose an OpenAI-compatible model in Studio → Models, or set the xai credential, then provision a new machine.", files: capture(m.workDir) };
    }
    const prompt = [
      String(input.instructions).trim(),
      `Required output: ${input.requiredOutput}`,
      given.length ? `Input files already on disk: ${given.join(", ")}. Read them. Do not assume contents you have not read.` : "",
    ].filter(Boolean).join("\n\n");
    try {
      const r = await (m.vm as any).exec(
        "/opt/fx/fx",
        ["ask", "--full-access", "--provider", "xai", "--model", fx.model, "--effort", "low", "--json", "--no-color", "--no-save", "--timeout", "25", "--system", FX_SYSTEM, "--", prompt],
        { user: "root", cwd: "/work", signal: AbortSignal.timeout(FX_TIMEOUT_MS), env: { FX_HOME: "/work/fxhome", FX_AUTO_UPGRADE: "0", XAI_API_KEY: fx.apiKey, PATH: `/opt/fx:${GUEST_PATH}` } },
      );
      let parsed: any = null;
      try { parsed = JSON.parse(r.stdout); } catch { /* raw output is kept below */ }
      mkdirSync(join(m.workDir, "_fx"), { recursive: true });
      writeFileSync(join(m.workDir, "_fx", `transcript-${Date.now()}.json`), redact(JSON.stringify({ exitCode: r.exitCode, stderr: String(r.stderr ?? "").slice(-4000), steps: parsed?.steps, tool_calls: parsed?.tool_calls, usage: parsed?.usage, error: parsed?.error, final_output: parsed?.final_output, raw: parsed ? undefined : String(r.stdout ?? "").slice(0, 4000) }, null, 2), fx.apiKey));
      const error = parsed?.error ? redact(typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error), fx.apiKey) : r.exitCode !== 0 ? `fx exited ${r.exitCode}: ${redact(String(r.stderr ?? "").slice(-600), fx.apiKey)}` : undefined;
      return {
        ok: r.exitCode === 0 && !parsed?.error,
        exitCode: r.exitCode ?? null,
        durationMs: Date.now() - started,
        ...(error ? { error } : {}),
        ...(typeof parsed?.final_output === "string" ? { claim: redact(parsed.final_output, fx.apiKey).slice(0, 2000) } : {}),
        ...(typeof parsed?.steps === "number" ? { steps: parsed.steps } : {}),
        files: capture(m.workDir, fx.apiKey),
      };
    } catch (e) {
      return { ok: false, exitCode: null, durationMs: Date.now() - started, error: e instanceof Error ? e.message : String(e), files: capture(m.workDir) };
    }
  }

  async function runCheck(m: Machine, input: any) {
    const started = Date.now();
    const before = new Map(capture(m.workDir).map((f) => [f.path, f.sha256]));
    try {
      const r = await (m.vm as any).exec("sh", ["-c", input.command], { user: "root", cwd: "/work", env: { PATH: GUEST_PATH }, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      const changed = capture(m.workDir).filter((f) => before.get(f.path) !== f.sha256);
      return { exitCode: r.exitCode ?? null, stdout: String(r.stdout ?? "").slice(0, 8000), stderr: String(r.stderr ?? "").slice(0, 4000), durationMs: Date.now() - started, files: changed };
    } catch (e) {
      return { exitCode: null, stdout: "", stderr: "", durationMs: Date.now() - started, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async function handle(item: ComponentWorkItem) {
    const input = item.input as any;
    // Report in the workspace the work was recorded in: the fleet's membership there is what admits it.
    const report = <T = unknown>(name: string, args: object) => ctx.call<T>(name, args, item.tenantId ? { tenant: item.tenantId } : undefined);
    if (item.resumed) {
      // An earlier attempt was cut off (the process restarted): its machine is gone, and what ran on it is unknown.
      await report("reports:lost", { machineId: input.machineId, ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.checkId ? { checkId: input.checkId } : {}) }).catch(() => {});
      return ctx.work.finish(item, { outcome: "unknown", error: { message: "interrupted by a restart" } });
    }
    try {
      if (item.kind === "provision") {
        try {
          const b = await boot(input.machineId, Number(input.memoryMiB) || 256);
          const { keep } = await report<{ keep: boolean }>("reports:booted", { machineId: input.machineId, ...b });
          if (!keep) {
            await stop(input.machineId);
            await report("reports:stopped", { machineId: input.machineId });
          }
        } catch (e) {
          await stop(input.machineId);
          lastError = e instanceof Error ? e.message : String(e);
          await report("reports:failed", { machineId: input.machineId, error: lastError });
        }
      } else if (item.kind === "release") {
        await stop(input.machineId);
        await report("reports:stopped", { machineId: input.machineId });
      } else {
        const m = machines.get(input.machineId);
        if (!m) {
          // Recorded as live, but not in this process (it restarted): the machine is lost.
          await report("reports:lost", { machineId: input.machineId, ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.checkId ? { checkId: input.checkId } : {}) });
        } else if (item.kind === "run") {
          const r = await (m.queue = m.queue.then(() => runTask(m, input)));
          await report("reports:taskDone", { taskId: input.taskId, ...(r as object) });
        } else if (item.kind === "check") {
          const r = await (m.queue = m.queue.then(() => runCheck(m, input)));
          await report("reports:checked", { checkId: input.checkId, ...(r as object) });
        }
      }
      await ctx.work.finish(item, { outcome: "done" });
    } catch (e) {
      ctx.log.error(`fleet: ${item.kind} ${item.id} failed: ${e instanceof Error ? e.message : e}`);
      await ctx.work.finish(item, { outcome: "failed", error: { message: e instanceof Error ? e.message : String(e) } }).catch(() => {});
    }
  }

  const inflight = new Set<Promise<unknown>>();
  const loop = (async () => {
    while (!stopped) {
      try {
        const items = await ctx.work.claim({ limit: 8, leaseMs: 330_000 });
        for (const item of items) {
          const p = handle(item).finally(() => inflight.delete(p));
          inflight.add(p);
        }
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  })();

  // Health is asked every few seconds, by the container, the router and anyone on the internet (/_feltkit/health).
  // Asking for the model is not free: resolving it records evidence, two records each time, which grew this app's store
  // without end. So health reuses one answer for FX_CHECK_MS; a task still asks for the model when it boots.
  let fxSeen: { at: number; answer: Promise<Fx> } | undefined;
  function fxForHealth(): Promise<Fx> {
    if (!fxSeen || Date.now() - fxSeen.at >= FX_CHECK_MS) fxSeen = { at: Date.now(), answer: fxModel() };
    return fxSeen.answer;
  }

  async function health() {
    const fx = await fxForHealth();
    return {
      state: "ready" as const,
      detail: `${machines.size} machine(s) running`,
      checks: {
        unkernel: { state: "ready" as const, detail: lastError ? `last error: ${lastError}` : "boots on demand" },
        fx: fx ? { state: "ready" as const, detail: `${fx.model} via ${fx.source}` } : { state: "unconfigured" as const, detail: "No model for FX: tasks can run as scripts only" },
      },
    };
  }

  return {
    health,
    async request(_req, res) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      // Public route (no sign-in): states only. Machine ids, counts, the model and error text stay in health(), which
      // only FeltKit's operator surfaces receive (M1 T3).
      res.end(JSON.stringify(publicStatus(await health())));
    },
    async close() {
      stopped = true;
      await loop;
      await Promise.allSettled([...inflight]);
      await Promise.allSettled([...machines.keys()].map(stop));
    },
  };
});
