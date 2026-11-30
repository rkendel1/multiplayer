/**
 * EVE Foundry, for people: give EVE an objective, watch it live, stop it. EVE's own tools are in fleet.ts; what the
 * machines did arrives through reports.ts. Everything here is in the session's workspace only.
 */
import { fail, s } from "@feltdb/feltkit";
import { LIMITS, app, artifacts, checks, foundryTasks as tasks, journal, machines, objectives } from "./app.js";
import { actorOf, liveMachines, note, now, releaseAll, ws } from "./_foundry.js";

/** Objectives, newest first. */
export const list = app.query({
  access: "foundry.read",
  handler: async (ctx) => {
    const rows = await ctx.db.find(objectives, {}, { orderBy: [{ field: "createdAt", direction: "desc" }], limit: 30 });
    return rows.map((o: any) => ({ id: o.id, text: o.text, status: o.status, accomplished: o.accomplished ?? null, createdAt: o.createdAt, finishedAt: o.finishedAt ?? null, createdBy: o.createdBy }));
  },
});

/** One objective with everything recorded for it: machines, tasks, checks, artifacts and its journal. */
export const detail = app.query({
  access: "foundry.read",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const o = await ctx.db.get(objectives, id);
    if (!o) return null;
    const byTime = { orderBy: [{ field: "createdAt", direction: "asc" as const }] };
    const [ms, ts, cs, as, steps] = await Promise.all([
      ctx.db.find(machines, { objectiveId: id }, byTime),
      ctx.db.find(tasks, { objectiveId: id }, byTime),
      ctx.db.find(checks, { objectiveId: id }, byTime),
      ctx.db.find(artifacts, { objectiveId: id }),
      journal.history(ctx, "objective", id, { limit: 200 }),
    ]);
    return { objective: o, machines: ms, tasks: ts, checks: cs, artifacts: as, journal: steps };
  },
});

/** The fleet across the environment: what runs now, against the limits. */
export const fleet = app.query({
  access: "foundry.read",
  handler: async (ctx) => {
    const live = await liveMachines(ctx);
    const running = await ctx.db.find(objectives, { status: "running" });
    return { live: live.length, running: running.map((o: any) => o.id), limits: LIMITS };
  },
});

/** Give EVE an objective. One runs at a time: machines and model spend are shared. */
export const start = app.mutation({
  access: "foundry.run",
  args: { text: s.string({ minLength: 8, maxLength: 4000 }) },
  handler: async (ctx, { text }) => {
    const running = await ctx.db.find(objectives, { status: "running" }, { limit: 1 });
    if (running.length >= LIMITS.objectives) fail("FAILED_PRECONDITION", "An objective is already running. Stop it or wait for EVE to finish.");
    const id = await ctx.db.insert(objectives, { workspaceId: ws(ctx), text: text.trim(), status: "running", createdBy: actorOf(ctx), createdAt: now() });
    await note(ctx, id, "objective.started", { text: text.trim().slice(0, 300) });
    return { id };
  },
});

/** Link the EVE session that works on the objective (the browser starts it as the person, then records it here). */
export const attachSession = app.mutation({
  access: "foundry.run",
  args: { id: s.string(), sessionId: s.string() },
  handler: async (ctx, { id, sessionId }) => {
    const o = await ctx.db.get(objectives, id);
    if (!o) fail("NOT_FOUND", `No objective ${id}.`);
    if (o.sessionId) fail("FAILED_PRECONDITION", "This objective already has an EVE session.");
    await ctx.db.patch(objectives, id, { sessionId });
    await note(ctx, id, "eve.session", { sessionId });
  },
});

/** Close an objective that could not start (EVE did not take it): failed, with the reason. */
export const abandon = app.mutation({
  access: "foundry.run",
  args: { id: s.string(), reason: s.string({ maxLength: 2000 }) },
  handler: async (ctx, { id, reason }) => {
    const o = await ctx.db.get(objectives, id);
    if (!o) fail("NOT_FOUND", `No objective ${id}.`);
    if (o.status !== "running") return;
    await ctx.db.patch(objectives, id, { status: "failed", summary: reason, finishedAt: now() });
    await releaseAll(ctx, id);
    await note(ctx, id, "objective.failed", { reason });
  },
});

/** Stop an objective: its machines are released; whatever they wrote stays recorded. */
export const stop = app.mutation({
  access: "foundry.run",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const o = await ctx.db.get(objectives, id);
    if (!o) fail("NOT_FOUND", `No objective ${id}.`);
    if (o.status !== "running") fail("FAILED_PRECONDITION", `Objective is already ${o.status}.`);
    await ctx.db.patch(objectives, id, { status: "stopped", finishedAt: now() });
    await releaseAll(ctx, id);
    await note(ctx, id, "objective.stopped", { by: actorOf(ctx).id });
  },
});

/**
 * The Board: every recorded step of the workspace's recent objectives, from the journal (each entry committed with
 * the change it describes, with its actor and time). The page merges EVE's own session facts into it.
 */
export const board = app.query({
  access: "foundry.read",
  args: { limit: s.optional(s.integer({ minimum: 1, maximum: 20 })) },
  handler: async (ctx, { limit }) => {
    const recent = await ctx.db.find(objectives, {}, { orderBy: [{ field: "createdAt", direction: "desc" }], limit: limit ?? 8 });
    return Promise.all(recent.map(async (o: any) => ({
      id: o.id,
      text: o.text,
      status: o.status,
      sessionId: o.sessionId ?? null,
      createdAt: o.createdAt,
      journal: await journal.history(ctx, "objective", o.id, { limit: 400 }),
    })));
  },
});
