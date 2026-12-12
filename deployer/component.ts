/**
 * The deployer: runs FeltKit's own deployment for a verified artifact, on this (trusted) host, and reports what the
 * platform answered. It is a thin adapter: every platform step is a FeltKit command, invoked with its supported
 * arguments, in the deployment's own directory.
 *
 *   1. Materialize: the artifact's files come from FeltDB (deploy:materials); each file's SHA-256 and the artifact's
 *      digest are checked against the deployment record before anything runs.
 *   2. Validate: `npm install`, then `feltkit deploy --target <platform>`, which builds the backend and frontend and
 *      boots the production build against throwaway state to prove it serves. Artifact-only targets end here (built).
 *   3. Deploy: `feltkit vercel|cloudflare|fly deploy --dir <artifact>` (AppBoundry: `feltkit deploy --target
 *      appboundry` uploads and deploys in step 2). The platform's token is set in that one process's environment and
 *      nowhere else; the deployed app's FeltDB settings go in a private `--from` file deleted right after.
 *   4. Report: ready only with the URL the platform gave (FeltKit's printout and .feltkit/deployment.json); failed
 *      with FeltKit's or the platform's own words; unknown when the host stopped mid-deploy. Logs are scrubbed of every
 *      credential value and of one-time sign-in links before they are stored.
 *
 * Untrusted code (M1 T6): the artifact is member-authored code. Installing, building and boot-checking it runs that code
 * as this server's own user, next to every workspace's state, the session secret and the credential vault. So this
 * host builds artifacts only when an operator declares it a dedicated build host (DEPLOYER_UNTRUSTED_BUILDS=this-host);
 * otherwise every deployment fails with CONFIGURATION and says why. Even then the artifact must take @feltdb/feltkit
 * from the registry (not a file:, link:, git or URL dependency it ships itself, whose bin this deployer would run), and
 * npm runs no lifecycle scripts. That narrows, but cannot remove, what a build runs: FeltKit builds and boots the
 * artifact's own code. Isolated builds are the real fix (see the M1 findings, T6).
 *
 * Credentials (FeltKit custody; FELTKIT_CREDENTIAL_<ID> in production): vercel, cloudflare, fly, appboundry (tokens)
 * and deploy-feltdb (the deployed app's FELTDB_* settings, as .env lines). The fleet, FX guests, room messages, model
 * prompts and the artifact's sources never see them. Child processes get a minimal environment: never this host's own
 * FELTKIT_* or model keys (FeltKit's env upload would otherwise pick FELTKIT_CREDENTIAL_* up from the environment).
 */
import { defineComponent, type ComponentContext, type ComponentWorkItem } from "@feltdb/feltkit/server";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

type Material = {
  status: string;
  environment: "preview" | "production";
  target: { platform: string; name: string; projectId?: string; orgId?: string; flyOrg?: string; cloudflareAccountId?: string; appboundryUrl?: string; appboundryHost?: string };
  digest: string;
  expected: Array<{ path: string; sha256: string; bytes: number }>;
  files: Array<{ path: string; sha256: string; text: string }>;
  url: string | null;
  inspectorUrl: string | null;
  providerDeploymentId: string | null;
};
type Run = { code: number | null; output: string; timedOut: boolean };

const REMOTE_DEPLOY = new Set(["vercel", "cloudflare", "fly"]);
const MANAGED_DATA = new Set(["vercel", "cloudflare", "hosted"]);
const TOKEN: Record<string, { credential: string; env: string } | undefined> = {
  vercel: { credential: "vercel", env: "VERCEL_TOKEN" },
  cloudflare: { credential: "cloudflare", env: "CLOUDFLARE_API_TOKEN" },
  fly: { credential: "fly", env: "FLY_API_TOKEN" },
  appboundry: { credential: "appboundry", env: "APPBOUNDRY_TOKEN" },
};
/** The host settings a child process may see: tools, network (proxy, CA) and FeltKit's supported CLI overrides. */
const PASS = /^(PATH|HOME|TMPDIR|LANG|LC_ALL|TERM|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|npm_config_cache|npm_config_registry|FELTKIT_(VERCEL|FLY|WRANGLER|DOCKER)_CLI)$/;
const STEP_TIMEOUT = { install: 10 * 60_000, build: 10 * 60_000, deploy: Number(process.env.DEPLOYER_DEPLOY_TIMEOUT_MS) || 20 * 60_000, inspect: 2 * 60_000 };

/** An operator's explicit statement that this host may build member-supplied artifacts. Anything else: it may not. */
const UNTRUSTED_BUILDS_OK = () => process.env.DEPLOYER_UNTRUSTED_BUILDS === "this-host";
const UNTRUSTED_BUILDS_REFUSAL = "This host does not build member-supplied artifacts: installing and building one runs its code here, next to every workspace's data and this server's secrets. An operator enables builds only on a dedicated, isolated build host (DEPLOYER_UNTRUSTED_BUILDS=this-host).";

/** A registry version or range of @feltdb/feltkit ("0.6.4", "^0.6.4", "~0.6.4"): never a package the artifact brings. */
export function registryVersion(spec: unknown): boolean {
  return typeof spec === "string" && /^[\^~]?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(spec.trim());
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function digestOf(files: Array<{ path: string; sha256: string }>) {
  return sha256([...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => `${f.path}\0${f.sha256}\n`).join(""));
}

function run(command: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs: number): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const keep = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-200_000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
    child.once("error", (e) => { clearTimeout(timer); resolve({ code: null, output: `${output}\n${e.message}`, timedOut }); });
    child.once("exit", (code) => { clearTimeout(timer); resolve({ code, output, timedOut }); });
  });
}

/** Remove secrets from text that will be stored: credential values, and lines with one-time sign-in material. */
function scrub(text: string, secrets: string[]) {
  let out = text.replace(/\x1b\[[0-9;]*m/g, "");
  for (const v of secrets) if (v && v.length >= 4) out = out.split(v).join("[redacted]");
  return out
    .split("\n")
    .filter((l) => !/\/_feltkit\/[^\s]*#|session token|paste this|token=|grant=/i.test(l))
    .join("\n");
}

/** The URL FeltKit reported for the deployment: its own printout, then what it recorded in .feltkit/deployment.json. */
function deployedUrl(platform: string, output: string, projectDir: string): string | null {
  const said = /(?:Preview deployed|Live|Deployed):\s+(https:\/\/[^\s]+)/.exec(output.replace(/\x1b\[[0-9;]*m/g, ""));
  if (said) return said[1].replace(/\/$/, "");
  try {
    const rec = JSON.parse(readFileSync(join(projectDir, ".feltkit", "deployment.json"), "utf8"));
    if (rec?.target === platform && typeof rec.url === "string") return rec.url;
  } catch { /* not recorded */ }
  return null;
}

/** Vercel's inspector link ("Inspect: https://vercel.com/<team>/<project>/<id>") and the deployment id in it. */
function inspector(output: string): { inspectorUrl?: string; providerDeploymentId?: string } {
  const m = /Inspect:\s+(https:\/\/vercel\.com\/[^\s\]]+)/.exec(output);
  if (!m) return {};
  return { inspectorUrl: m[1], providerDeploymentId: m[1].split("/").filter(Boolean).pop() };
}

/** FeltKit's error code from its printout ("✗ CONFIGURATION: …"), when it gave one. */
function failureOf(output: string, fallback: string) {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "").trim();
  const code = /\b(CONFIGURATION|UNAUTHORIZED|FORBIDDEN|NOT_FOUND|UNAVAILABLE|INVALID_ARGUMENT|FAILED_PRECONDITION|UPSTREAM_REJECTED|INTERNAL)\b/.exec(clean)?.[1] ?? fallback;
  const lines = clean.split("\n").filter(Boolean);
  // The platform's or FeltKit's own error lines when there are any; else the end of the output.
  const errors = lines.filter((l) => /\b(error|failed|refused|denied|missing)\b|✗/i.test(l));
  return { code, message: ((errors.length ? errors : lines).slice(-6).join("\n") || fallback).slice(0, 2000) };
}

export default defineComponent(async (ctx: ComponentContext) => {
  const root = process.env.DEPLOYER_DIR ?? join(process.cwd(), ".feltkit", ctx.environment.name, "deployments");
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => PASS.test(k) && typeof v === "string")) as Record<string, string>;
  let stopped = false;
  let lastError: string | null = null;

  // In-flight deployments, on disk: written before a deployment starts, removed once it is settled. One left over
  // when this process starts was cut off by a stop: its outcome is unknown, and it is reported so right away (its
  // work item's lease may take much longer to expire). Never redeployed.
  const ledger = join(root, ".inflight");
  mkdirSync(ledger, { recursive: true });
  const enter = (id: string, tenantId?: string) => writeFileSync(join(ledger, `${id}.json`), JSON.stringify({ id, tenantId: tenantId ?? null }));
  const leave = (id: string) => rmSync(join(ledger, `${id}.json`), { force: true });
  for (const name of readdirSync(ledger).filter((n) => n.endsWith(".json"))) {
    try {
      const { id, tenantId } = JSON.parse(readFileSync(join(ledger, name), "utf8"));
      await ctx.call("deploy:settle", { id, status: "unknown", failure: { code: "OUTCOME_UNKNOWN", message: "The deployment host stopped while this ran. Reconcile it against the platform before deploying again." } }, tenantId ? { tenant: tenantId } : undefined);
    } catch (e) {
      ctx.log.warn(`deployer: could not report ${name} as unknown: ${e instanceof Error ? e.message : e}`);
    }
    rmSync(join(ledger, name), { force: true });
  }

  async function deploy(item: ComponentWorkItem, report: <T = unknown>(name: string, args: object) => Promise<T>) {
    const id = String((item.input as any).deploymentId);
    const m = await report<Material | null>("deploy:materials", { id });
    if (!m || m.status !== "requested") return;
    const dir = join(root, id);
    const src = join(dir, "src");
    const artifact = join(dir, "artifact");
    const secrets: string[] = [];
    const steps: string[] = [];
    let log = "";
    const settle = (status: "ready" | "built" | "failed" | "unknown", extra: Record<string, unknown> = {}) =>
      report("deploy:settle", { id, status, log: scrub(log, secrets).slice(-8000), ...extra });
    const fail = (code: string, message: string) => settle("failed", { failure: { code, message: scrub(message, secrets).slice(0, 2000) } });
    const progress = async (status: "validating" | "submitted", step: string, feltkit?: string) => {
      steps.push(step);
      const r = await report<{ proceed: boolean }>("deploy:progress", { id, status, step, ...(feltkit ? { feltkit } : {}) });
      return r.proceed;
    };

    // 1. Materialize the verified artifact and check it against the record.
    if (!(await progress("validating", "materialize and check digests"))) return;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(src, { recursive: true });
    for (const f of m.files) {
      const rel = normalize(f.path).replace(/^(\.\.(\/|\\|$))+/, "");
      if (rel !== f.path || rel.startsWith("/") || rel.split("/").includes("..")) return fail("INVALID_ARGUMENT", `Refused a path outside the artifact: ${f.path}`);
      if (sha256(f.text) !== f.sha256) return fail("FAILED_PRECONDITION", `${f.path} does not match its recorded SHA-256; nothing was deployed.`);
      mkdirSync(dirname(join(src, rel)), { recursive: true });
      writeFileSync(join(src, rel), f.text);
    }
    if (m.files.length !== m.expected.length || digestOf(m.files) !== m.digest) return fail("FAILED_PRECONDITION", "The artifact's files do not match the deployment's digest; nothing was deployed.");

    // 2. Validate with FeltKit: install, then build and boot-check for the target. Only on a declared build host, and
    // only with FeltKit from the registry: the deployer runs FeltKit's bin, so it must not be one the artifact supplied.
    if (!UNTRUSTED_BUILDS_OK()) return fail("CONFIGURATION", UNTRUSTED_BUILDS_REFUSAL);
    let manifest: any = null;
    try { manifest = JSON.parse(readFileSync(join(src, "package.json"), "utf8")); } catch { /* checked below */ }
    const spec = manifest?.dependencies?.["@feltdb/feltkit"];
    if (!registryVersion(spec)) return fail("INVALID_ARGUMENT", `@feltdb/feltkit must be a registry version (for example "^0.6.4"), not ${JSON.stringify(spec ?? null)}: the deployer runs FeltKit's own command, never one the artifact brings.`);
    const platform = m.target.platform;
    const env = { ...baseEnv, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" };
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const installed = await run(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund"], src, env, STEP_TIMEOUT.install);
    log += `$ npm install --ignore-scripts\n${installed.output.slice(-3000)}\n`;
    if (installed.code !== 0) return fail("UNAVAILABLE", `npm install failed (exit ${installed.code}):\n${installed.output.slice(-1500)}`);
    const pkgFile = join(src, "node_modules", "@feltdb", "feltkit", "package.json");
    if (!existsSync(pkgFile)) return fail("FAILED_PRECONDITION", "@feltdb/feltkit did not install: this is not a FeltKit application.");
    if (lstatSync(dirname(pkgFile)).isSymbolicLink()) return fail("INVALID_ARGUMENT", "@feltdb/feltkit resolved to a link, not the registry package: nothing was built.");
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
    const bin = join(dirname(pkgFile), typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.feltkit);
    const feltkit = (args: string[], extra: Record<string, string>, timeout: number) => run(process.execPath, [bin, ...args], src, { ...env, ...extra }, timeout);

    // Credentials for this platform: only into the FeltKit process that needs them.
    const token = TOKEN[platform];
    const tokenValue = token ? await ctx.credential(token.credential) : null;
    if (token && !tokenValue) return fail("CONFIGURATION", `No ${token.credential} credential: an operator sets it with \`npx feltkit credential set ${token.credential}\` (FELTKIT_CREDENTIAL_${token.credential.toUpperCase()} in production).`);
    if (tokenValue) secrets.push(tokenValue);
    const platformEnv: Record<string, string> = token && tokenValue ? { [token.env]: tokenValue } : {};
    if (platform === "cloudflare" && m.target.cloudflareAccountId) platformEnv.CLOUDFLARE_ACCOUNT_ID = m.target.cloudflareAccountId;
    if (platform === "appboundry") {
      platformEnv.APPBOUNDRY_URL = m.target.appboundryUrl ?? "";
      if (m.target.appboundryHost) platformEnv.APPBOUNDRY_HOST = m.target.appboundryHost;
    }
    let fromFile: string | null = null;
    if (MANAGED_DATA.has(platform) && platform !== "hosted") {
      const values = await ctx.credential("deploy-feltdb");
      if (!values) return fail("CONFIGURATION", "No deploy-feltdb credential: the deployed app's FeltDB settings (FELTDB_URL, FELTDB_APPLICATION_ID, FELTDB_TOKEN as .env lines; `npx feltdb init-managed` writes them). Set it with `npx feltkit credential set deploy-feltdb`.");
      // .env lines, or the same KEY=value pairs on one line (Studio's key field is one line), separated by spaces or ";".
      const pairs = values.split(/[\n;]+|\s+(?=[A-Z][A-Z0-9_]*=)/).map((l) => l.trim()).filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l));
      if (!pairs.length) return fail("CONFIGURATION", "The deploy-feltdb credential holds no KEY=value settings (FELTDB_URL=… FELTDB_APPLICATION_ID=… FELTDB_TOKEN=…).");
      for (const pair of pairs) { const v = pair.split("=").slice(1).join("=").trim(); if (v) secrets.push(v); }
      fromFile = join(dir, "feltdb.env");
      writeFileSync(fromFile, `${pairs.join("\n")}\n`, { mode: 0o600 });
      chmodSync(fromFile, 0o600);
    }

    try {
      if (platform === "appboundry") {
        // FeltKit's AppBoundry target uploads and deploys in one step: this is the external effect.
        if (!(await progress("submitted", `feltkit deploy --target appboundry (@feltdb/feltkit ${pkg.version})`, pkg.version))) return;
        const r = await feltkit(["deploy", "--target", "appboundry", "--yes", "--out", artifact], platformEnv, STEP_TIMEOUT.deploy);
        log += `$ feltkit deploy --target appboundry\n${r.output}\n`;
        if (r.timedOut || r.code === null) return settle("unknown", { failure: { code: "OUTCOME_UNKNOWN", message: "The deployment was cut off; AppBoundry may have it. Reconcile before deploying again." } });
        if (r.code !== 0) return settle("failed", { failure: failureOf(scrub(r.output, secrets), "UNAVAILABLE") });
        const url = deployedUrl(platform, r.output, src);
        return url ? settle("ready", { url }) : settle("unknown", { failure: { code: "OUTCOME_UNKNOWN", message: "FeltKit reported success but no URL; reconcile with `feltkit status`." } });
      }

      const built = await feltkit(["deploy", "--target", platform, "--yes", "--out", artifact], {}, STEP_TIMEOUT.build);
      log += `$ feltkit deploy --target ${platform}\n${built.output.slice(-4000)}\n`;
      if (built.code !== 0) return fail("FAILED_PRECONDITION", `FeltKit did not build and verify the artifact:\n${failureOf(built.output, "BUILD_FAILED").message}`);
      if (!(await progress("validating", `feltkit deploy --target ${platform}: built and boot-verified (@feltdb/feltkit ${pkg.version})`, pkg.version))) return;
      if (!REMOTE_DEPLOY.has(platform)) return settle("built");

      // 3. Deploy with FeltKit's platform command. Vercel needs the project link `vercel link` would write.
      if (platform === "vercel") {
        mkdirSync(join(artifact, ".vercel"), { recursive: true });
        writeFileSync(join(artifact, ".vercel", "project.json"), JSON.stringify({ orgId: m.target.orgId, projectId: m.target.projectId }));
      }
      const args = [platform, "deploy", "--dir", artifact, "--no-sign-in"];
      if (platform === "vercel") args.push("--environment", m.environment);
      if (platform === "fly" && m.target.flyOrg) args.push("--org", m.target.flyOrg);
      if (fromFile) args.push("--from", fromFile);
      if (!(await progress("submitted", `feltkit ${platform} deploy${platform === "vercel" ? ` --environment ${m.environment}` : ""}`))) return;
      const r = await feltkit(args, platformEnv, STEP_TIMEOUT.deploy);
      log += `$ feltkit ${args.filter((a) => a !== fromFile).join(" ")}\n${r.output}\n`;
      const found = inspector(r.output);
      if (r.timedOut || r.code === null) {
        return settle("unknown", { ...found, failure: { code: "OUTCOME_UNKNOWN", message: `The deployment was cut off after it was submitted; ${platform} may have it. Reconcile before deploying again.` } });
      }
      if (r.code !== 0) return settle("failed", { ...found, failure: failureOf(scrub(r.output, secrets), "UPSTREAM_REJECTED") });
      const url = deployedUrl(platform, r.output, src);
      if (!url) return settle("unknown", { ...found, failure: { code: "OUTCOME_UNKNOWN", message: `FeltKit's ${platform} deploy succeeded but printed no URL; reconcile against ${platform}.` } });
      return settle("ready", { url, ...found });
    } finally {
      if (fromFile) rmSync(fromFile, { force: true });
    }
  }

  /** Ask the platform what became of an unknown outcome (Vercel: `vercel inspect`, the CLI FeltKit itself runs). */
  async function reconcile(item: ComponentWorkItem, report: <T = unknown>(name: string, args: object) => Promise<T>) {
    const id = String((item.input as any).deploymentId);
    const m = await report<Material | null>("deploy:materials", { id });
    if (!m || m.status !== "unknown") return;
    const ref = m.providerDeploymentId ?? m.url ?? m.inspectorUrl;
    if (m.target.platform !== "vercel" || !ref) {
      return report("deploy:settle", { id, status: "unknown", reconciled: true, failure: { code: "OUTCOME_UNKNOWN", message: `Nothing to look up automatically for ${m.target.platform}${ref ? "" : " (no deployment id or URL was recorded)"}. Check the platform's dashboard; the deployment stays unknown.` } });
    }
    const token = await ctx.credential("vercel");
    const cli = process.env.FELTKIT_VERCEL_CLI;
    const [command, argv] = cli ? [cli, ["inspect", ref]] : ["npx", ["--yes", "vercel", "inspect", ref]];
    const r = await run(command, argv, root, { ...baseEnv, ...(token ? { VERCEL_TOKEN: token } : {}) }, STEP_TIMEOUT.inspect);
    const out = scrub(r.output, token ? [token] : []);
    const state = /status\s+●?\s*(Ready|Error|Canceled|Building|Queued|Initializing)/i.exec(out)?.[1]?.toLowerCase();
    const url = /https:\/\/[^\s]+\.vercel\.app/.exec(out)?.[0] ?? m.url ?? undefined;
    if (r.code === 0 && state === "ready" && url) return report("deploy:settle", { id, status: "ready", url, reconciled: true, log: out.slice(-4000) });
    if (r.code === 0 && (state === "error" || state === "canceled")) return report("deploy:settle", { id, status: "failed", reconciled: true, log: out.slice(-4000), failure: { code: "UPSTREAM_REJECTED", message: `Vercel reports the deployment as ${state}.` } });
    return report("deploy:settle", { id, status: "unknown", reconciled: true, log: out.slice(-4000), failure: { code: "OUTCOME_UNKNOWN", message: state ? `Vercel reports it still ${state}; reconcile again later.` : "Vercel did not say; the deployment stays unknown." } });
  }

  async function handle(item: ComponentWorkItem) {
    const report = <T = unknown>(name: string, args: object) => ctx.call<T>(name, args, item.tenantId ? { tenant: item.tenantId } : undefined);
    try {
      if (item.resumed) {
        // The process stopped while this ran. Whether it reached the platform is not known: say so, never redo it.
        await report("deploy:settle", { id: (item.input as any).deploymentId, status: "unknown", failure: { code: "OUTCOME_UNKNOWN", message: "The deployment host restarted while this ran. Reconcile it against the platform before deploying again." } }).catch(() => undefined);
        return ctx.work.finish(item, { outcome: "unknown", error: { message: "interrupted by a restart" } });
      }
      if (item.kind === "deploy") {
        enter(String((item.input as any).deploymentId), item.tenantId);
        try { await deploy(item, report); } finally { leave(String((item.input as any).deploymentId)); }
      }
      else if (item.kind === "reconcile") await reconcile(item, report);
      await ctx.work.finish(item, { outcome: "done" });
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      ctx.log.error(`deployer: ${item.kind} ${item.id}: ${lastError}`);
      await report("deploy:settle", { id: (item.input as any).deploymentId, status: "unknown", failure: { code: "OUTCOME_UNKNOWN", message: `The deployer stopped unexpectedly: ${lastError.slice(0, 500)}` } }).catch(() => undefined);
      await ctx.work.finish(item, { outcome: "unknown", error: { message: lastError } }).catch(() => undefined);
    }
  }

  const inflight = new Set<Promise<unknown>>();
  const loop = (async () => {
    while (!stopped) {
      try {
        for (const item of await ctx.work.claim({ limit: 2, leaseMs: 45 * 60_000 })) {
          const p = handle(item).finally(() => inflight.delete(p));
          inflight.add(p);
        }
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  })();

  async function health() {
    if (!UNTRUSTED_BUILDS_OK()) return { state: "unconfigured" as const, detail: UNTRUSTED_BUILDS_REFUSAL };
    const have = Object.fromEntries(await Promise.all(["vercel", "cloudflare", "fly", "appboundry", "deploy-feltdb"].map(async (id) => [id, Boolean(await ctx.credential(id).catch(() => null))])));
    return {
      state: "ready" as const,
      detail: `${inflight.size} deployment(s) running`,
      checks: {
        vercel: have.vercel ? { state: "ready" as const, detail: "token set (preferred target)" } : { state: "unconfigured" as const, detail: "No vercel credential: `npx feltkit credential set vercel`" },
        feltdb: have["deploy-feltdb"] ? { state: "ready" as const } : { state: "unconfigured" as const, detail: "No deploy-feltdb credential: Vercel and Cloudflare deployments need the deployed app's FeltDB settings" },
        other: { state: "ready" as const, detail: ["cloudflare", "fly", "appboundry"].map((p) => `${p}: ${have[p] ? "set" : "not set"}`).join(", ") + (lastError ? `; last error: ${lastError}` : "") },
      },
    };
  }

  async function publicStatus() {
    const h: any = await health();
    const checks = Object.fromEntries(Object.entries(h.checks ?? {}).map(([k, c]: [string, any]) => [k, { state: c.state }]));
    if (UNTRUSTED_BUILDS_OK()) {
      const set = await Promise.all(["cloudflare", "fly", "appboundry"].map(async (p) => `${p}: ${(await ctx.credential(p).catch(() => null)) ? "set" : "not set"}`));
      (checks as any).other = { state: "ready", detail: set.join(", ") };
    }
    return { state: h.state, checks };
  }

  return {
    health,
    async request(_req, res) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      // Public route (no sign-in): states and which platforms have a key (the setup page's checklist), never the running
      // count or error text; those stay in health(), for FeltKit's operator surfaces (M1 T3).
      res.end(JSON.stringify(await publicStatus()));
    },
    async close() {
      stopped = true;
      await loop;
      await Promise.allSettled([...inflight]);
    },
  };
});
