/**
 * EVE Foundry's shared rules (foundry.ts, fleet.ts, reports.ts). Not functions themselves.
 */
import { fail } from "@feltdb/feltkit";
import { LIMITS, channels, journal, machines, messages, objectives, participants } from "./app.js";
import { readableChannels } from "./_authz.js";
import { EVE_PRINCIPAL, insertMessage, joinChannel } from "./_ops.js";

export type Actor = { id: string; type: string; name?: string };

/** The verified caller as an actor: a person, EVE (the agent's worker) or the fleet component. */
export function actorOf(ctx: any): Actor {
  const p = ctx.auth.requirePrincipal();
  const type = p.type === "user" ? "person" : p.id.startsWith("component:") ? "fleet" : "eve";
  return { id: p.id, type, ...(p.displayName ? { name: p.displayName } : {}) };
}

/** One step in an objective's journal, committed with the change it describes. */
export async function note(ctx: any, objectiveId: string, type: string, data: Record<string, unknown> = {}) {
  await journal.record(ctx, { subject: "objective", id: objectiveId, type, data });
}

export async function requireRunning(ctx: any, objectiveId: string) {
  const o = await ctx.db.get(objectives, objectiveId);
  // Operating an objective (machines, commands, reviews, finishing) needs the same right as seeing it: whoever cannot
  // read the room it was asked in is told it does not exist, before anything about its state is revealed.
  if (!o || !(await visibleTo(ctx))(o)) fail("NOT_FOUND", `No objective ${objectiveId}.`);
  if (o.status !== "running") fail("FAILED_PRECONDITION", `Objective ${objectiveId} is ${o.status}, not running.`);
  return o;
}

/** A machine EVE may use now: it exists, its objective is running, and the fleet reported it ready. */
export async function requireMachine(ctx: any, machineId: string, { ready = true } = {}) {
  const m = await ctx.db.get(machines, machineId);
  if (!m) fail("NOT_FOUND", `No machine ${machineId}.`);
  await requireRunning(ctx, m.objectiveId);
  if (ready && m.status !== "ready") fail("FAILED_PRECONDITION", `Machine ${machineId} is ${m.status}, not ready.`);
  return m;
}

export const LIVE = ["booting", "ready", "busy"] as const;

export async function liveMachines(ctx: any) {
  const out = [];
  for (const status of LIVE) out.push(...(await ctx.db.find(machines, { status })));
  return out;
}

export async function assertCapacity(ctx: any) {
  const live = await liveMachines(ctx);
  if (live.length >= LIMITS.machines) {
    fail("FAILED_PRECONDITION", `All ${LIMITS.machines} machines are in use. Release one first.`);
  }
}

/** Ask the fleet to stop every live machine of an objective (recorded as durable work in this transaction). */
export async function releaseAll(ctx: any, objectiveId: string) {
  const ms = await ctx.db.find(machines, { objectiveId });
  for (const m of ms) {
    if (m.status === "stopped" || m.status === "error" || m.status === "lost") continue;
    ctx.afterCommit.work("fleet", "release", { machineId: m.id });
  }
}

/** Wait in an action until `read` returns something `done` accepts, or the deadline passes. */
export async function waitFor<T>(ctx: any, read: () => Promise<T>, done: (v: T) => boolean, timeoutMs: number): Promise<T> {
  const until = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value)) {
    if (Date.now() > until) return value;
    if (ctx.signal?.aborted) fail("CANCELLED" as any, "The caller cancelled.");
    await new Promise((r) => setTimeout(r, 250));
    value = await read();
  }
  return value;
}

export const now = () => Date.now();

/** The session's workspace: every Foundry record is stamped with it (the collections are tenant-scoped). */
export function ws(ctx: any): string {
  return ctx.auth.tenant?.id ?? fail("FAILED_PRECONDITION", "Open a workspace first.");
}

// ── EVE in rooms ──────────────────────────────────────────────────────────────────────────────────────────────────

/** EVE's handle in conversations: `@eve <objective>` in any room asks it. */
export const EVE_HANDLE = "eve";

/**
 * EVE's profile (@eve). One for the application, like the room agent's: in each workspace it stands for the
 * member FeltKit admitted with the "eve" role (EVE's worker there; see profileOf in _ops.ts). Null until EVE is a
 * member of the session's workspace.
 */
export async function ensureEveParticipant(ctx: any): Promise<string | null> {
  if (!(await ctx.tenancy.members()).some((m: any) => m.role === "eve")) return null;
  const [existing] = await ctx.db.find(participants, { principalId: EVE_PRINCIPAL });
  if (existing) return existing.id;
  // An @eve profile recorded before it became application-wide (bound to one workspace's worker): rebind it.
  const [byHandle] = await ctx.db.find(participants, { handle: EVE_HANDLE });
  if (byHandle) { await ctx.db.patch(participants, byHandle.id, { principalId: EVE_PRINCIPAL }); return byHandle.id; }
  return ctx.db.insert(participants, {
    principalId: EVE_PRINCIPAL, kind: "agent", agentType: "workspace", handle: EVE_HANDLE, displayName: "EVE",
    title: "Runs work in Linux machines and accepts it only from evidence", createdAt: Date.now(),
  });
}

/**
 * A person asked EVE in a room (messages:send saw `@eve`): record the objective with the message, in the same
 * transaction. The asker's session then hands it to EVE (foundry:claim, then EVE's session under their grant).
 */
export async function requestFromMessage(ctx: any, channel: { id: string; workspaceId: string }, message: { id: string; text: string }, asker: { id: string; principalId: string; displayName: string }, eveId: string) {
  const text = message.text.replace(new RegExp(`(^|\\s)@(${EVE_HANDLE}|assistant)\\b[,:]?`, "gi"), " ").replace(/\s+/g, " ").trim();
  if (text.length < 8) return null;
  // Asked in the thread of an earlier request: a follow-up, which may build on that objective's files and deployments.
  const sent = await ctx.db.get(messages, message.id);
  const root = sent?.rootId ? await ctx.db.get(messages, sent.rootId) : null;
  const follows = root?.objectiveId ?? undefined;
  const id = await ctx.db.insert(objectives, {
    workspaceId: channel.workspaceId, text: text.slice(0, 4000), status: "requested", channelId: channel.id, messageId: message.id, requestedBy: asker.id, ...(follows ? { follows } : {}),
    createdBy: { id: asker.principalId, type: "person", name: asker.displayName }, createdAt: now(),
  });
  await ctx.db.patch(messages, message.id, { objectiveId: id });
  await joinChannel(ctx, channel.workspaceId, channel.id, eveId);
  await note(ctx, id, "objective.requested", { text: text.slice(0, 300), channelId: channel.id, messageId: message.id });
  return id;
}

/** EVE answers in the thread of the message that asked it. Authored by EVE's participant; written by the app. */
export async function eveSays(ctx: any, objective: { channelId?: string; messageId?: string; requestedBy?: string }, text: string) {
  if (!objective.channelId || !objective.messageId) return;
  const [eve] = await ctx.db.find(participants, { handle: EVE_HANDLE });
  const channel = await ctx.db.get(channels, objective.channelId);
  const root = await ctx.db.get(messages, objective.messageId);
  if (!eve || !channel || !root) return;
  await insertMessage(ctx, channel, eve.id, { text, root: root.rootId ? await ctx.db.get(messages, root.rootId) : root, mentions: objective.requestedBy ? [objective.requestedBy] : [] });
}

/**
 * Who may see an objective: whoever can read the room it was asked in. EVE and the fleet (no participant) act
 * under a person's grant or as the application's component, inside this workspace only.
 */
export async function visibleTo(ctx: any): Promise<(o: { channelId?: string }) => boolean> {
  const p = ctx.auth.principal;
  const [me] = p ? await ctx.db.find(participants, { principalId: p.id }) : [];
  // EVE and the fleet (not people) act without a profile, inside this workspace only.
  if (me?.kind === "agent" || (!me && p && p.type !== "user")) return () => true;
  // A person without a profile yet belongs to no conversation: only the public rooms their role may read.
  const readable = new Set((await readableChannels(ctx, me?.id ?? "", ctx.auth.tenant?.role ?? "guest")).map((c: any) => c.id));
  return (o) => !o.channelId || readable.has(o.channelId);
}
