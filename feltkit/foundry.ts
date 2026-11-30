/**
 * EVE, for people. EVE is the room agent: a message with `@eve <objective>` in any room asks it. messages:send
 * records the objective with that message (requestFromMessage); the asker's session hands it to EVE (claim, then
 * EVE's session under the asker's grant, then attachSession); EVE answers in the message's thread. Everyone who can
 * read the room sees the work, live, under the message; nobody else does.
 *
 * EVE's own tools are in fleet.ts; what the machines did arrives through reports.ts. Everything is in the session's
 * workspace only.
 */
import { fail, s } from "@feltdb/feltkit";
import { LIMITS, activity, app, artifacts, channels, checks, foundryTasks as tasks, journal, machines, objectives, participants } from "./app.js";
import { actorOf, ensureEveParticipant, eveSays, liveMachines, note, now, releaseAll, visibleTo } from "./_foundry.js";
import { loadWorkspace } from "./_authz.js";
import { record } from "./_util.js";
import { ensureDeployParticipant } from "./deploy.js";

async function requireVisible(ctx: any, id: string) {
  const o = await ctx.db.get(objectives, id);
  if (!o || !(await visibleTo(ctx))(o)) fail("NOT_FOUND", "Not found.");
  return o;
}

/** Objectives the caller can see, newest first, with the room each was asked in. */
export const list = app.query({
  access: "foundry.read",
  handler: async (ctx) => {
    const see = await visibleTo(ctx);
    const rows = (await ctx.db.find(objectives, {}, { orderBy: [{ field: "createdAt", direction: "desc" }], limit: 60 })).filter(see).slice(0, 30);
    const names = new Map((await ctx.db.find(channels, {})).map((c: any) => [c.id, c.name]));
    return rows.map((o: any) => ({ id: o.id, text: o.text, status: o.status, accomplished: o.accomplished ?? null, createdAt: o.createdAt, finishedAt: o.finishedAt ?? null, createdBy: o.createdBy, channelId: o.channelId ?? null, channelName: o.channelId ? names.get(o.channelId) ?? null : null, messageId: o.messageId ?? null }));
  },
});

/** One objective with everything recorded for it: machines, tasks, checks, artifacts and its journal. */
export const detail = app.query({
  access: "foundry.read",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const o = await ctx.db.get(objectives, id);
    if (!o || !(await visibleTo(ctx))(o)) return null;
    const byTime = { orderBy: [{ field: "createdAt", direction: "asc" as const }] };
    const [ms, ts, cs, as, steps] = await Promise.all([
      ctx.db.find(machines, { objectiveId: id }, byTime),
      ctx.db.find(tasks, { objectiveId: id }, byTime),
      ctx.db.find(checks, { objectiveId: id }, byTime),
      ctx.db.find(artifacts, { objectiveId: id }),
      journal.history(ctx, "objective", id, { limit: 400 }),
    ]);
    const asker = o.requestedBy ? await ctx.db.get(participants, o.requestedBy) : null;
    return { objective: o, requester: asker ? { id: asker.id, displayName: asker.displayName } : null, machines: ms, tasks: ts, checks: cs, artifacts: as, journal: steps };
  },
});

/** The fleet across the workspace: what runs now, against the limits. */
export const fleet = app.query({
  access: "foundry.read",
  handler: async (ctx) => {
    const live = await liveMachines(ctx);
    const running = await ctx.db.find(objectives, { status: "running" });
    return { live: live.length, running: running.length, limits: LIMITS };
  },
});

/**
 * An admin brought EVE into the workspace (FeltKit activated its worker): give it a profile so `@eve` resolves in
 * rooms. Idempotent. Refused until FeltKit has admitted EVE's worker here.
 */
export const enable = app.mutation({
  access: "agents.manage",
  returns: s.string(),
  handler: async (ctx) => {
    const { participant, workspaceId } = await loadWorkspace(ctx);
    const id = (await ensureEveParticipant(ctx)) ?? fail("FAILED_PRECONDITION", "EVE is not a member of this workspace yet: activate it first.");
    await ensureDeployParticipant(ctx);
    if (!(await ctx.db.find(activity, { type: "agent.added", subjectId: id })).length) {
      await record(ctx, workspaceId, participant.id, "agent.added", `${participant.displayName} added @eve to the workspace`, id);
    }
    return id;
  },
});

/**
 * The asker hands their request to EVE: requested → running. Only the person who asked (EVE works under their
 * grant), and one objective runs at a time in a workspace (machines and model spend are shared).
 */
export const claim = app.mutation({
  access: "foundry.run",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const o = await requireVisible(ctx, id);
    const { participant } = await loadWorkspace(ctx);
    if (o.requestedBy !== participant.id) fail("FORBIDDEN", "Only the person who asked EVE can hand it over: EVE works under their grant.");
    if (o.status !== "requested") fail("FAILED_PRECONDITION", `It is already ${o.status}.`);
    const running = await ctx.db.find(objectives, { status: "running" }, { limit: 1 });
    if (running.length >= LIMITS.objectives) fail("FAILED_PRECONDITION", "EVE is working on another objective in this workspace. Try again when it finishes.");
    await ctx.db.patch(objectives, id, { status: "running" });
    await note(ctx, id, "objective.started", { text: o.text.slice(0, 300) });
    // A follow-up tells EVE what it builds on: the earlier objective it may read (fleet_objective_state) and use.
    const context = o.follows ? `\n\nThis follows up objective ${o.follows} (same thread): read it with fleet_objective_state; its tasks' files can be inputs, and its deployments say what is live.` : "";
    return { id, text: `${o.text}${context}` };
  },
});

/** Link the EVE session that works on the objective (the asker's browser starts it as them, then records it here). */
export const attachSession = app.mutation({
  access: "foundry.run",
  args: { id: s.string(), sessionId: s.string() },
  handler: async (ctx, { id, sessionId }) => {
    const o = await requireVisible(ctx, id);
    if (o.sessionId) fail("FAILED_PRECONDITION", "This objective already has an EVE session.");
    await ctx.db.patch(objectives, id, { sessionId });
    await note(ctx, id, "eve.session", { sessionId });
  },
});

/** Close an objective EVE could not take: failed, with the reason, said in the room. */
export const abandon = app.mutation({
  access: "foundry.run",
  args: { id: s.string(), reason: s.string({ maxLength: 2000 }) },
  handler: async (ctx, { id, reason }) => {
    const o = await requireVisible(ctx, id);
    if (o.status !== "running" && o.status !== "requested") return;
    await ctx.db.patch(objectives, id, { status: "failed", summary: reason, finishedAt: now() });
    await releaseAll(ctx, id);
    await note(ctx, id, "objective.failed", { reason });
    await eveSays(ctx, o, `I could not take this on: ${reason}`);
  },
});

/** Stop an objective: its machines are released; whatever they wrote stays recorded. Anyone in the room may. */
export const stop = app.mutation({
  access: "foundry.run",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const o = await requireVisible(ctx, id);
    if (o.status !== "running" && o.status !== "requested") fail("FAILED_PRECONDITION", `It is already ${o.status}.`);
    const who = actorOf(ctx);
    await ctx.db.patch(objectives, id, { status: "stopped", finishedAt: now() });
    await releaseAll(ctx, id);
    await note(ctx, id, "objective.stopped", { by: who.id });
    await eveSays(ctx, o, `Stopped by ${who.name ?? who.id}. Machines released; the files captured so far stay readable here.`);
  },
});

/**
 * The Board: every recorded step of the recent objectives the caller can see (or of one), from the journal (each
 * entry committed with the change it describes, with its actor and time). The page merges EVE's session facts in.
 */
export const board = app.query({
  access: "foundry.read",
  args: { limit: s.optional(s.integer({ minimum: 1, maximum: 20 })), objectiveId: s.optional(s.string()) },
  handler: async (ctx, { limit, objectiveId }) => {
    const see = await visibleTo(ctx);
    const recent = objectiveId
      ? ([await ctx.db.get(objectives, objectiveId)].filter(Boolean) as any[])
      : await ctx.db.find(objectives, {}, { orderBy: [{ field: "createdAt", direction: "desc" }], limit: 40 });
    const names = new Map((await ctx.db.find(channels, {})).map((c: any) => [c.id, c.name]));
    return Promise.all(recent.filter(see).slice(0, limit ?? 8).map(async (o: any) => ({
      id: o.id,
      text: o.text,
      status: o.status,
      sessionId: o.sessionId ?? null,
      createdAt: o.createdAt,
      channelName: o.channelId ? names.get(o.channelId) ?? null : null,
      journal: await journal.history(ctx, "objective", o.id, { limit: 400 }),
    })));
  },
});
