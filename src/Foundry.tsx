/**
 * EVE in the workspace. EVE is the room agent: `@eve <objective>` in any room asks it, and the request's card under
 * that message (EveRequest) shows its work live to everyone in the room, with a toggle for the detail and its Board.
 * The Board screen shows every request the caller can see, with each part of the system that took part.
 *
 * Nothing here is composed after the fact. Machines, tasks, checks and artifacts are live queries on FeltDB records
 * the fleet reported. The Board's timeline is the objective journal (an audit trail committed with each change,
 * with its actor and time), and EVE's own session facts (model steps, the calls it made, what it said) read from
 * eve's record of the session, placed in the order eve recorded them.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { EveFact } from "@feltdb/feltkit/client";
import { useFeltKit, useMutation, useQueryState } from "@feltdb/feltkit/react";
import { api } from "../feltkit/_generated/api";
import type { useToasts } from "./ui";
import { DeployPanel } from "./Deploy";

type Toasts = ReturnType<typeof useToasts>;
const AGENT = "eve";

// ── EVE in the workspace ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * EVE is the room agent, so an admin's session brings it into the workspace without being asked: FeltKit activates
 * EVE's worker here, the fleet (component:fleet) joins to run its machines, and foundry:enable gives EVE its @eve
 * profile. Idempotent; once per workspace and tab. Anyone else's session leaves it to an admin.
 */
const enabling = new Set<string>();
export function useEnsureEve(workspaceId: string, isAdmin: boolean, hasEve: boolean, toasts: Toasts) {
  const client = useFeltKit();
  const enable = useMutation(api.foundry.enable);
  useEffect(() => {
    if (!isAdmin || hasEve || enabling.has(workspaceId)) return;
    enabling.add(workspaceId);
    void (async () => {
      const status = await client.eve(AGENT).status();
      if (!status.activated) await client.eve(AGENT).activate();
      // The fleet runs EVE's machines; the deployer runs FeltKit's deployments (it alone holds the platforms' tokens).
      for (const [id, role] of [["component:fleet", "fleet"], ["component:deployer", "deployer"]]) {
        await client.addMember(id, role).catch((e: any) => { if (e?.code !== "CONFLICT" && !/already/i.test(String(e?.message))) throw e; });
      }
      await enable({});
    })().catch((e) => { enabling.delete(workspaceId); toasts.error(`EVE could not join this workspace: ${e?.message ?? e}`); });
  }, [workspaceId, isAdmin, hasEve]);
}

/** Hand a request to EVE as the person who asked: claim it, start EVE's session under their grant, link it. */
const handingOver = new Set<string>();
function useHandOver(id: string, toasts: Toasts) {
  const client = useFeltKit();
  const claim = useMutation(api.foundry.claim);
  const attach = useMutation(api.foundry.attachSession);
  const abandon = useMutation(api.foundry.abandon);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (handingOver.has(id)) return;
    handingOver.add(id);
    setBusy(true);
    try {
      const { text } = await claim({ id });
      try {
        const { sessionId } = await client.eve(AGENT).start(`Objective ${id}: ${text}`);
        await attach({ id, sessionId });
      } catch (e: any) {
        await abandon({ id, reason: `EVE's session did not start: ${String(e?.message ?? e).slice(0, 300)}` }).catch(() => undefined);
        throw e;
      }
    } catch (e) {
      handingOver.delete(id);
      toasts.error(e);
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

/**
 * The request under the message that asked EVE: its state, live, for everyone in the room, and a toggle that shows
 * the work (machines, files, commands, reviews) or its Board right there.
 */
export function EveRequest({ id, me, toasts }: { id: string; me: { id: string }; toasts: Toasts }) {
  const d = useQueryState(api.foundry.detail, { id });
  const stop = useMutation(api.foundry.stop);
  const hand = useHandOver(id, toasts);
  const key = `eve:open:${id}`;
  const [open, setOpen] = useState(() => { try { return sessionStorage.getItem(key) === "1"; } catch { return false; } });
  const [tab, setTab] = useState<"work" | "board">("work");
  const data: any = d.data;
  const o = data?.objective;
  const mine = o?.requestedBy === me.id;
  // The asker's own session hands the request over as soon as it sees it (the message's sender, normally at once).
  const auto = useRef(false);
  useEffect(() => {
    if (o?.status === "requested" && mine && !auto.current) { auto.current = true; void hand.run(); }
  }, [o?.status, mine]);
  const elapsed = useElapsed(o?.createdAt ?? Date.now(), o?.finishedAt);
  if (!data) return d.error ? null : <div className="ef-request muted small">◆ EVE…</div>;
  const toggle = () => { const next = !open; setOpen(next); try { sessionStorage.setItem(key, next ? "1" : "0"); } catch { /* private window */ } };
  return (
    <section className={`ef-request ${STATUS[o.status]?.tone ?? ""}`} aria-label="EVE's work on this request">
      <div className="ef-request-head">
        <span className="ef-request-mark" aria-hidden>◆</span>
        <strong>EVE</strong>
        <Status status={o.status} />
        <span className="muted small">{o.status === "requested" ? (mine ? "handing it to EVE…" : `waiting for ${data.requester?.displayName ?? "the asker"} to hand it over`) : `${elapsed} s · ${data.machines.length} machine${data.machines.length === 1 ? "" : "s"} · ${data.tasks.length} task${data.tasks.length === 1 ? "" : "s"} · ${data.checks.length} check${data.checks.length === 1 ? "" : "s"} · ${data.artifacts.length} file${data.artifacts.length === 1 ? "" : "s"}`}</span>
        <span className="grow" />
        {o.status === "requested" && mine ? <button className="small" disabled={hand.busy} onClick={() => { handingOver.delete(id); void hand.run(); }}>{hand.busy ? "Handing over…" : "Hand it to EVE"}</button> : null}
        {o.status === "running" || o.status === "requested" ? <button className="ghost small" onClick={() => void stop({ id }).catch(toasts.error)}>■ Stop</button> : null}
        <button className="ghost small" aria-expanded={open} onClick={toggle}>{open ? "Hide work ▴" : "Show work ▾"}</button>
      </div>
      {o.summary ? <p className="ef-request-summary">{o.summary}</p> : null}
      {open ? (
        <div className="ef-request-body">
          <div className="ef-tabs" role="tablist">
            <button role="tab" aria-selected={tab === "work"} className={tab === "work" ? "on" : ""} onClick={() => setTab("work")}>Work</button>
            <button role="tab" aria-selected={tab === "board"} className={tab === "board" ? "on" : ""} onClick={() => setTab("board")}>Board</button>
          </div>
          {tab === "work" ? <Pipeline data={data} toasts={toasts} /> : <ObjectiveBoard id={id} />}
        </div>
      ) : null}
    </section>
  );
}

const STATUS: Record<string, { label: string; tone: string }> = {
  running: { label: "Running", tone: "run" },
  accomplished: { label: "Accomplished", tone: "ok" },
  incomplete: { label: "Not accomplished", tone: "warn" },
  failed: { label: "Failed", tone: "bad" },
  stopped: { label: "Stopped", tone: "muted" },
  booting: { label: "Booting", tone: "run" },
  ready: { label: "Ready", tone: "ok" },
  busy: { label: "Working", tone: "run" },
  error: { label: "Error", tone: "bad" },
  lost: { label: "Lost", tone: "bad" },
  awaiting_review: { label: "Awaiting review", tone: "warn" },
  accepted: { label: "Accepted", tone: "ok" },
  revise: { label: "Revise", tone: "warn" },
  retry: { label: "Retry", tone: "warn" },
  interrupted: { label: "Interrupted", tone: "bad" },
  done: { label: "Done", tone: "ok" },
};

function Status({ status }: { status: string }) {
  const s = STATUS[status] ?? { label: status, tone: "muted" };
  return <span className={`ef-pill ${s.tone}`}>{s.tone === "run" ? <span className="ef-spin" aria-hidden /> : null}{s.label}</span>;
}

function useElapsed(from: number, to?: number | null) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (to) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [to]);
  return Math.max(0, Math.round(((to ?? now) - from) / 1000));
}

function Pipeline({ data, toasts }: { data: any; toasts: Toasts }) {
  const [file, setFile] = useState<string | null>(null);
  const o = data.objective;
  const machineOf = (mid: string) => data.machines.find((m: any) => m.id === mid);
  const art = data.artifacts.find((a: any) => a.id === file);
  return (
    <article className="ef-detail">
      <ol className="ef-pipeline">
        {data.tasks.map((t: any, i: number) => {
          const m = machineOf(t.machineId);
          const cs = data.checks.filter((c: any) => c.machineId === t.machineId);
          return (
            <li key={t.id} className="ef-stage">
              <div className="ef-stage-head">
                <span className="ef-step">{i + 1}</span>
                <strong className="ef-role">{t.role}</strong>
                <span className={`ef-engine ${t.engine}`}>{t.engine === "fx" ? "FX worker" : "Script worker"}</span>
                <Status status={t.status} />
              </div>
              {m ? (
                <div className="ef-machine">
                  <span className={`ef-dot ${STATUS[m.status]?.tone ?? ""}`} aria-hidden />
                  <code>{m.id.slice(-8)}</code>
                  <span>{m.uname ?? "booting…"}</span>
                  {m.bootMs != null ? <span>boot {m.bootMs} ms</span> : null}
                  <span>{m.memoryMiB} MiB</span>
                  <span className="muted">{STATUS[m.status]?.label ?? m.status}</span>
                  {m.error ? <span className="error-text">{m.error}</span> : null}
                </div>
              ) : null}
              <p className="ef-instr">{t.instructions}</p>
              {t.inputs.length ? <p className="small muted">Inputs: {t.inputs.map((x: any) => x.path).join(", ")} (from FeltDB, copied into /work/inputs)</p> : null}
              {t.claim ? <Labeled label="Worker's claim (not acceptance)"><pre className="ef-pre">{t.claim}</pre></Labeled> : null}
              {t.error ? <p className="error-text small">{t.error}</p> : null}
              {t.files.length ? (
                <div className="ef-files">
                  {t.files.map((p: string) => {
                    const a = data.artifacts.find((x: any) => x.machineId === t.machineId && x.path === p);
                    return <button key={p} className={`ef-file ${a && file === a.id ? "on" : ""}`} onClick={() => a && setFile(file === a.id ? null : a.id)} disabled={!a}>📄 {p}{a ? <span className="muted"> · {a.bytes} B</span> : null}</button>;
                  })}
                </div>
              ) : null}
              {art && art.machineId === t.machineId ? (
                <div className="ef-artifact">
                  <div className="small muted">{art.path} · {art.bytes} bytes · sha256 <code>{art.sha256.slice(0, 16)}…</code>{art.truncated ? " · first 16 KB" : ""}</div>
                  <pre className="ef-pre">{art.text}</pre>
                </div>
              ) : null}
              {cs.map((c: any) => (
                <div key={c.id} className="ef-term">
                  <div><span className="ef-prompt">eve@{t.machineId.slice(-6)}:/work$</span> {c.command}</div>
                  {c.status === "running" ? <div className="muted">running…</div> : (
                    <>
                      {c.stdout ? <pre>{c.stdout}</pre> : null}
                      {c.stderr ? <pre className="ef-err">{c.stderr}</pre> : null}
                      <div className={c.exitCode === 0 ? "ef-exit ok" : "ef-exit bad"}>exit {String(c.exitCode)}{c.durationMs != null ? ` · ${c.durationMs} ms` : ""}</div>
                    </>
                  )}
                </div>
              ))}
              {t.review ? <div className={`ef-review ${t.review.decision}`}><strong>EVE: {t.review.decision}</strong> — {t.review.notes}</div> : null}
              {t.status === "accepted" ? <DeployPanel taskId={t.id} toasts={toasts} /> : null}
            </li>
          );
        })}
        {!data.tasks.length ? <li className="muted pad">{o.status === "running" ? "EVE is planning…" : "No tasks were assigned."}</li> : null}
      </ol>
    </article>
  );
}

function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return <div className="ef-labeled"><div className="small muted">{label}</div>{children}</div>;
}

// ── The Board ─────────────────────────────────────────────────────────────────────────────────────────────────────

type Lane = "People" | "EVE" | "Model" | "FeltKit" | "AppPort" | "Fleet" | "unkernel" | "FX" | "Script" | "Deployer" | "Platform" | "FeltDB";
export const LANES: Lane[] = ["People", "EVE", "Model", "FeltKit", "AppPort", "Fleet", "unkernel", "FX", "Script", "Deployer", "Platform", "FeltDB"];
type Hop = { lane: Lane; who?: string; text: string; tone?: "ok" | "bad" };
type Row = { key: string; at: number | null; approx?: boolean; kind: string; tone: string; hops: Hop[]; detail?: string; code?: string; objective: string };

const WRITE_TOOLS: Record<string, string> = {
  fleet_machines_provision: "machine.provision",
  fleet_tasks_run: "task.assigned",
  fleet_machines_verify: "check.started",
  fleet_tasks_review: "task.reviewed",
  fleet_machines_release: "machine.release",
  fleet_objective_finish: "objective.finished",
};

const cap = (tool: string) => tool.replace(/_/g, ".");
const short = (s: unknown, n = 160) => { const t = typeof s === "string" ? s : JSON.stringify(s ?? ""); return t.length > n ? `${t.slice(0, n)}…` : t; };
const actorName = (id: string) => id.replace(/^feltkit:[^:]+:/, "").replace(/^worker:/, "");

/** One journal entry as a row: what happened, and every part of the system it passed through. */
function journalRow(e: any, objective: string): Row {
  const d = e.data ?? {};
  const base = { key: `j${e.id}`, at: e.at, objective };
  const person = actorName(e.actor);
  const viaEve = (call: string): Hop[] => [{ lane: "EVE", text: `called ${call}` }, { lane: "FeltKit", text: "bridge → app function" }, { lane: "AppPort", text: "checked grant" }];
  switch (e.type) {
    case "objective.requested": return { ...base, kind: "Asked in the room", tone: "people", hops: [{ lane: "People", who: person, text: "asked @eve" }, { lane: "FeltKit", text: "messages:send" }, { lane: "FeltDB", text: "recorded with the message" }], detail: d.text };
    case "objective.started": return { ...base, kind: "Handed to EVE", tone: "people", hops: [{ lane: "People", who: person, text: "handed it over" }, { lane: "FeltKit", text: "one objective at a time" }, { lane: "FeltDB", text: "running" }] };
    case "eve.session": return { ...base, kind: "Session started", tone: "people", hops: [{ lane: "People", who: person, text: "started EVE's session" }, { lane: "FeltKit", text: "signed identity + work grant" }, { lane: "EVE", text: `session ${String(d.sessionId).slice(-8)}` }] };
    case "machine.provision": return { ...base, kind: "Capability call", tone: "call", hops: [...viaEve("fleet.machines.provision"), { lane: "FeltDB", text: "recorded work for the fleet" }, { lane: "Fleet", text: "claimed it" }], detail: `role: ${d.role}` };
    case "machine.ready": return { ...base, kind: "Machine booted", tone: "machine", hops: [{ lane: "Fleet", text: "booted" }, { lane: "unkernel", text: `${d.uname} in ${d.bootMs} ms`, tone: "ok" }, { lane: "FeltDB", text: "recorded" }], code: String(d.machineId) };
    case "machine.error": return { ...base, kind: "Machine failed", tone: "bad", hops: [{ lane: "Fleet", text: "boot failed" }, { lane: "unkernel", text: "error", tone: "bad" }], detail: d.error };
    case "machine.lost": return { ...base, kind: "Machine lost", tone: "bad", hops: [{ lane: "Fleet", text: "restarted; machine gone", tone: "bad" }, { lane: "FeltDB", text: "marked lost" }] };
    case "task.assigned": return { ...base, kind: "Task assigned", tone: "call", hops: [...viaEve("fleet.tasks.run"), { lane: "FeltDB", text: d.inputs?.length ? `resolved inputs: ${d.inputs.join(", ")}` : "recorded work" }, { lane: "Fleet", text: `queued for ${d.engine === "fx" ? "FX" : "a script"}` }], detail: `${d.role} task on ${String(d.machineId).slice(-8)}` };
    case "task.finished": return { ...base, kind: "Worker finished", tone: d.ok ? "machine" : "bad", hops: [{ lane: d.engine === "fx" ? "FX" : "Script", text: `${d.role} worker exited ${d.exitCode}`, tone: d.ok ? "ok" : "bad" }, { lane: "unkernel", text: `/work on ${String(d.machineId ?? "").slice(-8)}` }, { lane: "Fleet", text: `captured ${(d.files ?? []).length} file(s) + sha256` }, { lane: "FeltDB", text: "stored as artifacts" }], detail: (d.files ?? []).join(", ") || "no files", };
    case "check.started": return { ...base, kind: "Verification", tone: "call", hops: [...viaEve("fleet.machines.verify"), { lane: "Fleet", text: "run in the machine" }], code: `$ ${d.command}` };
    case "check.finished": return { ...base, kind: "Observed output", tone: d.exitCode === 0 ? "machine" : "bad", hops: [{ lane: "unkernel", text: `exit ${d.exitCode}`, tone: d.exitCode === 0 ? "ok" : "bad" }, { lane: "Fleet", text: "reported stdout" }, { lane: "FeltDB", text: "recorded as evidence" }], code: d.command ? `$ ${d.command}\n${String(d.stdout ?? "").trimEnd()}` : String(d.stdout ?? "") };
    case "task.reviewed": return { ...base, kind: `Review: ${d.decision}`, tone: d.decision === "accept" ? "ok" : "warn", hops: [{ lane: "EVE", text: `decided ${d.decision}`, tone: d.decision === "accept" ? "ok" : "bad" }, { lane: "AppPort", text: "checked grant" }, { lane: "FeltDB", text: "recorded the review" }], detail: d.notes };
    case "machine.release": return { ...base, kind: "Release", tone: "call", hops: [...viaEve("fleet.machines.release"), { lane: "Fleet", text: "stop the machine" }] };
    case "machine.stopped": return { ...base, kind: "Machine stopped", tone: "machine", hops: [{ lane: "Fleet", text: "stopped" }, { lane: "unkernel", text: "halted; files kept in FeltDB" }] };
    case "objective.finished": return { ...base, kind: d.accomplished ? "Accomplished" : "Not accomplished", tone: d.accomplished ? "ok" : "warn", hops: [{ lane: "EVE", text: d.accomplished ? "claimed success" : "closed without success" }, { lane: "FeltKit", text: d.accomplished ? "evidence gate passed: accepted task + exit 0" : "no gate needed", tone: d.accomplished ? "ok" : undefined }, { lane: "FeltDB", text: "recorded the verdict" }], detail: d.summary };
    case "objective.stopped": return { ...base, kind: "Stopped", tone: "warn", hops: [{ lane: "People", who: person, text: "stopped it" }, { lane: "Fleet", text: "releases machines" }] };
    case "deploy.requested": return { ...base, kind: "Deploy requested", tone: "call", hops: [{ lane: d.by?.startsWith("worker:") ? "EVE" : "People", who: d.by?.startsWith("worker:") ? undefined : person, text: `asked ${d.environment === "production" ? "deploy.production" : "deploy.preview"}` }, { lane: "FeltKit", text: "checked artifact + target" }, { lane: "AppPort", text: "checked grant" }, { lane: "FeltDB", text: "recorded work for the deployer" }], detail: `${d.target} (${d.platform}) · artifact ${String(d.digest ?? "").slice(0, 12)}` };
    case "deploy.validating": return { ...base, kind: "Deploy: building", tone: "machine", hops: [{ lane: "Deployer", text: d.step }, { lane: "FeltKit", text: "build + boot check" }] };
    case "deploy.submitted": return { ...base, kind: "Deploy: submitted", tone: "call", hops: [{ lane: "Deployer", text: d.step }, { lane: "Platform", text: "accepted the request" }] };
    case "deploy.ready": return { ...base, kind: "Deployed", tone: "ok", hops: [{ lane: "Platform", text: "confirmed ready", tone: "ok" }, { lane: "Deployer", text: "reported" }, { lane: "FeltDB", text: "recorded + published to the room" }], detail: d.url };
    case "deploy.built": return { ...base, kind: "Built", tone: "ok", hops: [{ lane: "FeltKit", text: "artifact built and verified", tone: "ok" }, { lane: "FeltDB", text: "recorded" }] };
    case "deploy.failed": return { ...base, kind: "Deploy failed", tone: "bad", hops: [{ lane: "Platform", text: "failed", tone: "bad" }, { lane: "Deployer", text: "reported its words" }], detail: d.failure };
    case "deploy.unknown": return { ...base, kind: "Deploy unknown", tone: "warn", hops: [{ lane: "Deployer", text: "outcome unknown", tone: "bad" }, { lane: "FeltDB", text: "blocks a blind redeploy" }], detail: d.failure };
    case "deploy.reconcile": return { ...base, kind: "Reconcile", tone: "call", hops: [{ lane: "People", who: person, text: "asked the platform" }, { lane: "Deployer", text: "looks it up" }] };
    case "objective.failed": return { ...base, kind: "Failed", tone: "bad", hops: [{ lane: "FeltKit", text: "objective failed", tone: "bad" }], detail: d.reason };
    default: return { ...base, kind: e.type, tone: "", hops: [{ lane: "FeltDB", text: e.type }], detail: short(d) };
  }
}

/** EVE's session facts as rows, in eve's order. Write calls carry the journal step they caused (their anchor). */
function factRows(facts: EveFact[], objective: string, sid: string): Array<Row & { anchor?: string }> {
  const out: Array<Row & { anchor?: string }> = [];
  const calls = new Map<string, { tool: string; input: unknown }>();
  let model: { id?: string; tokensIn?: number; tokensOut?: number } = {};
  facts.forEach((f, i) => {
    const d: any = f.data ?? {};
    const key = `f${sid}${i}`;
    const row = (r: Omit<Row, "key" | "at" | "objective">) => out.push({ key, at: null, objective, ...r });
    switch (f.type) {
      case "delivery.consumed": {
        const text = (d.parts ?? []).filter((p: any) => p.kind === "text").map((p: any) => p.text).join("\n");
        if (text) row({ kind: "Message to EVE", tone: "people", hops: [{ lane: "People", text: "wrote" }, { lane: "FeltKit", text: "channel auth" }, { lane: "EVE", text: "received" }], detail: short(text, 220) });
        break;
      }
      case "model.started": model = { id: d.modelId }; break;
      case "usage.recorded": model.tokensIn = d.usage?.inputTokens; model.tokensOut = d.usage?.outputTokens; break;
      case "model.settled":
        row({ kind: "Model step", tone: "model", hops: [{ lane: "EVE", text: "model step" }, { lane: "Model", who: model.id, text: `${d.outcome}${d.finishReason ? ` (${d.finishReason})` : ""}`, tone: d.outcome === "completed" ? undefined : "bad" }], detail: model.tokensIn != null ? `${model.tokensIn} tokens in · ${model.tokensOut} out` : undefined });
        break;
      case "call.requested": {
        const tool = d.capability?.name ?? "tool";
        calls.set(d.callId, { tool, input: d.input });
        if (WRITE_TOOLS[tool]) out.push({ key, at: null, objective, kind: "", tone: "", hops: [], anchor: WRITE_TOOLS[tool] });
        break;
      }
      case "call.settled": {
        const c = calls.get(d.callId);
        if (!c) break;
        const failed = d.outcome !== "completed";
        if (WRITE_TOOLS[c.tool] && !failed) break; // the journal shows what it did
        row({ kind: failed ? "Refused" : "Capability call", tone: failed ? "bad" : "read", hops: [{ lane: "EVE", text: `called ${c.tool}` }, { lane: "FeltKit", text: "bridge → app function" }, { lane: "AppPort", text: failed ? "refused" : "checked grant", tone: failed ? "bad" : undefined }, { lane: "FeltDB", text: failed ? "nothing written" : "answered" }], code: `${cap(c.tool)} ${short(c.input, 140)}`, detail: failed ? short(d.error ?? d.output, 300) : short(d.output, 200) });
        break;
      }
      case "content.completed":
        if (d.kind === "text" && d.phase === "reply" && d.value) row({ kind: "Agent report", tone: "eve", hops: [{ lane: "EVE", text: "reported" }], detail: short(d.value, 600) });
        break;
      case "turn.settled":
        row({ kind: "Turn completed", tone: d.outcome === "failed" ? "bad" : "eve", hops: [{ lane: "EVE", text: `turn ${d.outcome ?? "settled"}` }, { lane: "FeltDB", text: "recorded the run" }] });
        break;
    }
  });
  return out;
}

/** Journal (timed) and EVE's facts (ordered, untimed) in one order: each write call's facts go before the step it caused. */
function merge(journal: Row[], facts: Array<Row & { anchor?: string }>, types: string[]): Row[] {
  const out: Row[] = [];
  let j = 0;
  let buffer: Row[] = [];
  const flushTo = (k: number) => { out.push(...journal.slice(j, k)); j = k; for (const b of buffer) out.push({ ...b, at: out.at(-1)?.at ?? journal[k]?.at ?? null, approx: true }); buffer = []; };
  for (const f of facts) {
    if (f.anchor) {
      const k = types.findIndex((t, idx) => idx >= j && t === f.anchor);
      if (k >= 0) flushTo(k);
      continue;
    }
    buffer.push(f);
  }
  flushTo(journal.length);
  return out;
}

/** Board rows for the recent objectives the caller can see (or one): the journal and EVE's facts, newest first. */
function useBoardRows(objectiveId?: string) {
  const client = useFeltKit();
  const board = useQueryState(api.foundry.board, objectiveId ? { objectiveId, limit: 1 } : { limit: 6 });
  const [facts, setFacts] = useState<Record<string, EveFact[]>>({});
  const sessions = (board.data ?? []).filter((o: any) => o.sessionId).map((o: any) => `${o.sessionId}:${o.status}`).join(",");

  // EVE's facts for each objective's session: followed while it runs, read once when it is over.
  useEffect(() => {
    const stops: Array<() => void> = [];
    for (const o of (board.data ?? []) as any[]) {
      if (!o.sessionId) continue;
      if (o.status === "running") stops.push(client.eve(AGENT).follow(o.sessionId, (f) => setFacts((x) => ({ ...x, [o.sessionId]: f })), () => undefined));
      else void client.eve(AGENT).history(o.sessionId).then((f) => setFacts((x) => ({ ...x, [o.sessionId]: f })), () => undefined);
    }
    return () => stops.forEach((s) => s());
  }, [client, sessions]);

  const rows = useMemo(() => {
    const all: Row[] = [];
    for (const o of (board.data ?? []) as any[]) {
      const label = `${o.channelName ? `#${o.channelName} · ` : ""}${short(o.text, 90)}`;
      const journal = [...o.journal].sort((a: any, b: any) => a.seq - b.seq);
      const jr = journal.map((e: any) => journalRow(e, label));
      const fr = o.sessionId && facts[o.sessionId] ? factRows(facts[o.sessionId], label, o.sessionId) : [];
      all.push(...merge(jr, fr, journal.map((e: any) => e.type)).map((r, i) => ({ ...r, order: i, oat: o.createdAt }) as any));
    }
    // Newest first: objectives by start, rows within one in reverse of their recorded order.
    return all.sort((a: any, b: any) => b.oat - a.oat || b.order - a.order);
  }, [board.data, facts]);
  return { rows, loading: !board.data, error: board.error };
}

function BoardList({ rows, compact }: { rows: Row[]; compact?: boolean }) {
  return (
    <ol className={`ef-board ${compact ? "compact" : ""}`}>
      {rows.map((r) => (
        <li key={r.key} className="ef-board-row">
          <time className="ef-time" title={r.approx ? "Placed by EVE's recorded order (no clock of its own)" : "FeltDB commit time"}>{r.at ? `${r.approx ? "≈ " : ""}${new Date(r.at).toLocaleTimeString()}` : ""}</time>
          <span className={`ef-kind ${r.tone}`}>{r.kind}</span>
          <div className="ef-flow">
            <div className="ef-hops">
              {r.hops.map((h, i) => (
                <span key={i} className="ef-hop">
                  {i ? <span className="ef-arrow" aria-hidden>→</span> : null}
                  <span className={`ef-lane lane-${h.lane}`}>{h.who ?? h.lane}</span>
                  <span className={h.tone === "ok" ? "ef-ok" : h.tone === "bad" ? "ef-bad" : ""}>{h.text}</span>
                </span>
              ))}
            </div>
            {r.code ? <pre className="ef-code">{r.code}</pre> : null}
            {r.detail ? <div className="ef-row-detail">{r.detail}</div> : null}
            {compact ? null : <div className="ef-row-objective">{r.objective}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** One objective's Board, inside its request card in the room. */
function ObjectiveBoard({ id }: { id: string }) {
  const { rows, loading, error } = useBoardRows(id);
  if (error) return <p className="error-text small">{error.message}</p>;
  if (loading) return <p className="muted small">Loading…</p>;
  return rows.length ? <BoardList rows={rows} compact /> : <p className="muted small">Nothing recorded yet.</p>;
}

/** The workspace's Board: every request to EVE the caller can see, across rooms. */
export function BoardScreen(props: { onBack: () => void }) {
  const { rows, loading, error } = useBoardRows();
  const [lane, setLane] = useState<Lane | "All">("All");

  const counts = useMemo(() => {
    const c: Record<string, number> = { All: rows.length };
    for (const l of LANES) c[l] = rows.filter((r) => r.hops.some((h) => h.lane === l)).length;
    return c;
  }, [rows]);
  const shown = lane === "All" ? rows : rows.filter((r) => r.hops.some((h) => h.lane === lane));

  return (
    <div className="settings-view foundry">
      <header className="conv-head">
        <button className="icon-btn back" onClick={props.onBack} aria-label="Back to conversations">‹</button>
        <h1>▦ Board</h1>
      </header>
      <div className="foundry-body">
        <p className="muted ef-board-lead">Every recorded step of every objective, newest first, with each part of the system it passed through. EVE proposes; FeltKit and AppPort decide; the fleet's report from the machine is the only evidence of an effect. Times are FeltDB commit times; EVE's model steps and reads carry no clock of their own and are placed in the order EVE recorded them (≈).</p>
        <div className="ef-filters" role="toolbar" aria-label="Filter by part">
          {(["All", ...LANES] as const).map((l) => (
            <button key={l} className={`ef-filter ${lane === l ? "on" : ""}`} onClick={() => setLane(l)} aria-pressed={lane === l}>
              {l !== "All" ? <span className={`ef-swatch lane-${l}`} aria-hidden /> : null}{l} {counts[l] ?? 0}
            </button>
          ))}
        </div>
        {error ? <p className="error-text">{error.message}</p> : null}
        {loading ? <p className="muted">Loading…</p> : !rows.length ? <p className="muted">Nothing recorded yet. Ask <span className="mention">@eve</span> in any room.</p> : (
          <BoardList rows={shown} />
        )}
      </div>
    </div>
  );
}
