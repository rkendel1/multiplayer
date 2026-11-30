/**
 * What the fleet component reports. Only it holds `fleet.report`: EVE can ask for work, but it cannot say what a
 * machine did. Each report commits the outcome and its journal entry together. The fleet calls these in the workspace
 * the work was recorded in (its membership there, added with EVE).
 */
import { s } from "@feltdb/feltkit";
import { app, artifacts, checks, foundryTasks as tasks, machines, objectives } from "./app.js";
import { note, now } from "./_foundry.js";

const captured = s.object({ path: s.string(), bytes: s.integer(), sha256: s.string(), text: s.string({ maxLength: 16000 }), truncated: s.boolean() });

async function capture(ctx: any, m: any, taskId: string | undefined, files: Array<{ path: string; bytes: number; sha256: string; text: string; truncated: boolean }>) {
  for (const f of files) {
    const [existing] = await ctx.db.find(artifacts, { machineId: m.id, path: f.path }, { limit: 1 });
    const record = { workspaceId: m.workspaceId, objectiveId: m.objectiveId, machineId: m.id, ...(taskId ? { taskId } : {}), ...f, capturedAt: now() };
    if (!existing) await ctx.db.insert(artifacts, record);
    else if (existing.sha256 !== f.sha256) await ctx.db.replace(artifacts, existing.id, record);
  }
}

export const booted = app.mutation({
  access: "fleet.report",
  args: { machineId: s.string(), bootMs: s.number(), uname: s.string(), model: s.optional(s.string()) },
  handler: async (ctx, { machineId, bootMs, uname, model }) => {
    const m = await ctx.db.get(machines, machineId);
    if (!m || m.status !== "booting") return { keep: false };
    const o = await ctx.db.get(objectives, m.objectiveId);
    // The objective ended while it booted: the fleet stops it again.
    if (!o || o.status !== "running") return { keep: false };
    await ctx.db.patch(machines, machineId, { status: "ready", bootMs, uname: uname.slice(0, 400), readyAt: now(), ...(model ? { model } : {}) });
    await note(ctx, m.objectiveId, "machine.ready", { machineId, bootMs, uname: uname.slice(0, 160) });
    return { keep: true };
  },
});

export const failed = app.mutation({
  access: "fleet.report",
  args: { machineId: s.string(), error: s.string() },
  handler: async (ctx, { machineId, error }) => {
    const m = await ctx.db.get(machines, machineId);
    if (!m) return;
    await ctx.db.patch(machines, machineId, { status: "error", error: error.slice(0, 2000), stoppedAt: now() });
    await note(ctx, m.objectiveId, "machine.error", { machineId, error: error.slice(0, 400) });
  },
});

export const taskDone = app.mutation({
  access: "fleet.report",
  args: {
    taskId: s.string(),
    ok: s.boolean(),
    exitCode: s.nullable(s.number()),
    durationMs: s.number(),
    error: s.optional(s.string()),
    claim: s.optional(s.string()),
    steps: s.optional(s.number()),
    files: s.array(captured, { maxItems: 200 }),
  },
  handler: async (ctx, r) => {
    const t = await ctx.db.get(tasks, r.taskId);
    if (!t || t.status !== "running") return;
    const m = await ctx.db.get(machines, t.machineId);
    await capture(ctx, m, t.id, r.files);
    await ctx.db.patch(tasks, t.id, {
      status: "awaiting_review",
      ok: r.ok,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      ...(r.error ? { error: r.error.slice(0, 2000) } : {}),
      ...(r.claim ? { claim: r.claim.slice(0, 4000) } : {}),
      ...(r.steps != null ? { steps: r.steps } : {}),
      files: r.files.map((f) => f.path),
      finishedAt: now(),
    });
    if (m && m.status === "busy") await ctx.db.patch(machines, m.id, { status: "ready" });
    await note(ctx, t.objectiveId, "task.finished", { taskId: t.id, machineId: t.machineId, role: t.role, engine: t.engine, ok: r.ok, exitCode: r.exitCode, files: r.files.map((f) => f.path).slice(0, 20), durationMs: r.durationMs });
  },
});

export const checked = app.mutation({
  access: "fleet.report",
  args: { checkId: s.string(), exitCode: s.nullable(s.number()), stdout: s.string(), stderr: s.string(), durationMs: s.number(), error: s.optional(s.string()), files: s.optional(s.array(captured, { maxItems: 200 })) },
  handler: async (ctx, r) => {
    const c = await ctx.db.get(checks, r.checkId);
    if (!c || c.status !== "running") return;
    const m = await ctx.db.get(machines, c.machineId);
    // A check can write files too (validation.md): capture them as the machine's artifacts.
    if (m && r.files?.length) await capture(ctx, m, c.taskId, r.files);
    if (m && r.files?.length && c.taskId) {
      const t = await ctx.db.get(tasks, c.taskId);
      if (t) await ctx.db.patch(tasks, t.id, { files: [...new Set([...t.files, ...r.files.map((f) => f.path)])].slice(0, 200) });
    }
    await ctx.db.patch(checks, c.id, { status: r.error ? "error" : "done", exitCode: r.exitCode, stdout: r.stdout.slice(0, 8000), stderr: (r.error ?? r.stderr).slice(0, 4000), durationMs: r.durationMs });
    await note(ctx, c.objectiveId, "check.finished", { checkId: c.id, machineId: c.machineId, command: c.command, exitCode: r.exitCode, stdout: r.stdout.slice(0, 400) });
  },
});

export const stopped = app.mutation({
  access: "fleet.report",
  args: { machineId: s.string() },
  handler: async (ctx, { machineId }) => {
    const m = await ctx.db.get(machines, machineId);
    if (!m || m.status === "stopped" || m.status === "lost") return;
    await ctx.db.patch(machines, machineId, { status: m.status === "error" ? "error" : "stopped", stoppedAt: now() });
    await note(ctx, m.objectiveId, "machine.stopped", { machineId });
  },
});

/**
 * Machines live only in the fleet's process. After a restart, a machine recorded as live is gone: the first work
 * that reaches it (or the work the restart cut off, `resumed`) reports it here. It is marked lost, and whatever was
 * running on it is closed as interrupted: its outcome is unknown, and EVE must not assume it.
 */
export const lost = app.mutation({
  access: "fleet.report",
  args: { machineId: s.string(), taskId: s.optional(s.string()), checkId: s.optional(s.string()) },
  handler: async (ctx, { machineId, taskId, checkId }) => {
    const m = await ctx.db.get(machines, machineId);
    if (!m) return;
    if (["booting", "ready", "busy"].includes(m.status)) {
      await ctx.db.patch(machines, m.id, { status: "lost", error: "The fleet restarted; this machine did not survive it.", stoppedAt: now() });
      await note(ctx, m.objectiveId, "machine.lost", { machineId });
    }
    if (taskId) {
      const t = await ctx.db.get(tasks, taskId);
      if (t && t.status === "running") await ctx.db.patch(tasks, t.id, { status: "interrupted", error: "The machine was lost while this task ran; its outcome is unknown.", finishedAt: now() });
    }
    if (checkId) {
      const c = await ctx.db.get(checks, checkId);
      if (c && c.status === "running") await ctx.db.patch(checks, c.id, { status: "error", stderr: "The machine was lost while this command ran." });
    }
  },
});
