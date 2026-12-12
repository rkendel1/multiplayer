/**
 * EVE's tools: every one an AppPort capability (`fleet.*`) that EVE calls as itself, under the work grant of the
 * person who gave it the objective. Nothing here runs a machine: a mutation records durable work for the fleet
 * component (`ctx.afterCommit.work`), the component does it and reports back through reports.ts, and the actions
 * below wait for that report so EVE gets an answer it can act on. What EVE is told is what the fleet recorded.
 */
import { fail, s } from "@feltdb/feltkit";
import { LIMITS, app, artifacts, checks, deployments, foundryTasks as tasks, machines, objectives } from "./app.js";
import { createApi } from "@feltdb/feltkit/client";
import { eveSays, ws, actorOf, assertCapacity, note, now, releaseAll, requireMachine, requireRunning, visibleTo, waitFor } from "./_foundry.js";

// Untyped references to this module's internal functions: the typed `api` would refer to these actions' own types.
const api: any = createApi<any>();

const BOOT_WAIT_MS = 90_000;
const RUN_WAIT_MS = 240_000;
const CHECK_WAIT_MS = 30_000;

const objectiveView = s.doc(objectives).pick("id", "text", "status");
const machineView = s.doc(machines).pick("id", "role", "status", "bootMs", "uname", "error");
const taskView = s.object({
  id: s.string(),
  role: s.string(),
  machineId: s.string(),
  engine: s.string(),
  status: s.string(),
  requiredOutput: s.string(),
  files: s.array(s.string()),
  review: s.optional(s.string()),
});
const checkView = s.doc(checks).pick("id", "machineId", "command", "exitCode");

// ── Reading ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Readers see an objective, and its machines' files, only if they can read the room it was asked in, exactly as
 * foundry.detail does (visibleTo). A person who cannot is told it does not exist.
 */
async function visibleObjective(ctx: any, objectiveId: string) {
  const o = await ctx.db.get(objectives, objectiveId);
  if (!o || !(await visibleTo(ctx))(o)) fail("NOT_FOUND", `No objective ${objectiveId}.`);
  return o;
}
async function visibleMachine(ctx: any, machineId: string) {
  const m = await ctx.db.get(machines, machineId);
  if (!m) fail("NOT_FOUND", `No machine ${machineId}.`);
  await visibleObjective(ctx, m.objectiveId);
  return m;
}

export const state = app.query({
  access: "fleet.read",
  args: { objectiveId: s.string() },
  returns: s.object({
    objective: objectiveView,
    follows: s.optional(s.string()),
    machines: s.array(machineView),
    tasks: s.array(taskView),
    checks: s.array(checkView),
    deployments: s.array(s.object({ id: s.string(), status: s.string(), environment: s.string(), target: s.string(), platform: s.string(), taskId: s.string(), url: s.optional(s.string()), failure: s.optional(s.string()) })),
    limits: s.object({ machines: s.number(), memoryMiB: s.number() }),
  }),
  capability: { name: "fleet.objective.state", description: "The objective with its machines, tasks (and your reviews), the checks you ran, and its deployments. `follows` names an earlier objective this one builds on: read it the same way. Use it to re-orient." },
  handler: async (ctx, { objectiveId }) => {
    const o = await visibleObjective(ctx, objectiveId);
    const ms = await ctx.db.find(machines, { objectiveId });
    const ts = await ctx.db.find(tasks, { objectiveId });
    const cs = await ctx.db.find(checks, { objectiveId });
    const ds = (await ctx.db.find(deployments, {})).filter((d: any) => d.source.objectiveId === objectiveId);
    return {
      objective: { id: o.id, text: o.text, status: o.status },
      ...(o.follows ? { follows: o.follows } : {}),
      deployments: ds.map((d: any) => ({ id: d.id, status: d.status, environment: d.environment, target: d.target.name, platform: d.target.platform, taskId: d.source.taskId, ...(d.url ? { url: d.url } : {}), ...(d.failure ? { failure: d.failure.message.slice(0, 300) } : {}) })),
      machines: ms.map((m: any) => ({ id: m.id, role: m.role, status: m.status, ...(m.bootMs != null ? { bootMs: m.bootMs } : {}), ...(m.uname ? { uname: m.uname } : {}), ...(m.error ? { error: m.error } : {}) })),
      tasks: ts.map((t: any) => ({ id: t.id, role: t.role, machineId: t.machineId, engine: t.engine, status: t.status, requiredOutput: t.requiredOutput, files: t.files, ...(t.review ? { review: t.review.decision } : {}) })),
      checks: cs.map((c: any) => ({ id: c.id, machineId: c.machineId, command: c.command, exitCode: c.exitCode ?? null })),
      limits: { machines: LIMITS.machines, memoryMiB: LIMITS.memoryMiB },
    };
  },
});

export const listArtifacts = app.query({
  access: "fleet.read",
  args: { machineId: s.string() },
  returns: s.array(s.doc(artifacts).pick("path", "bytes", "sha256")),
  capability: { name: "fleet.artifacts.list", description: "Files the worker wrote in a machine's /work, captured with their size and SHA-256. Still readable after the machine is released." },
  handler: async (ctx, { machineId }) => {
    await visibleMachine(ctx, machineId);
    const rows = await ctx.db.find(artifacts, { machineId }, { orderBy: [{ field: "path", direction: "asc" }] });
    return rows.map((a: any) => ({ path: a.path, bytes: a.bytes, sha256: a.sha256 }));
  },
});

export const readArtifact = app.query({
  access: "fleet.read",
  args: { machineId: s.string(), path: s.string() },
  returns: s.doc(artifacts).pick("path", "bytes", "sha256", "text", "truncated"),
  capability: { name: "fleet.artifacts.read", description: "Read a captured file (path relative to /work). The text is exactly what was on disk, up to 16 KB." },
  handler: async (ctx, { machineId, path }) => {
    await visibleMachine(ctx, machineId);
    const rel = path.replace(/^\/?work\//, "").replace(/^\/+/, "");
    const [a] = await ctx.db.find(artifacts, { machineId, path: rel }, { limit: 1 });
    if (!a) fail("NOT_FOUND", `No file ${rel} was captured on ${machineId}. List the artifacts first.`);
    return { path: a.path, bytes: a.bytes, sha256: a.sha256, text: a.text, truncated: a.truncated };
  },
});

// ── Recording work for the fleet (internal: only the actions below call these) ─────────────────────────────────────

export const recordProvision = app.mutation({
  access: "fleet.operate",
  visibility: "internal",
  args: { objectiveId: s.string(), role: s.string({ minLength: 2, maxLength: 40 }) },
  handler: async (ctx, { objectiveId, role }) => {
    await requireRunning(ctx, objectiveId);
    await assertCapacity(ctx);
    const id = await ctx.db.insert(machines, { workspaceId: ws(ctx), objectiveId, role, status: "booting", memoryMiB: LIMITS.memoryMiB, createdAt: now() });
    ctx.afterCommit.work("fleet", "provision", { machineId: id, memoryMiB: LIMITS.memoryMiB }, { maxAttempts: 1 });
    await note(ctx, objectiveId, "machine.provision", { machineId: id, role, by: actorOf(ctx).id });
    return id;
  },
});

export const recordRun = app.mutation({
  access: "fleet.operate",
  visibility: "internal",
  args: {
    machineId: s.string(),
    role: s.string({ minLength: 2, maxLength: 40 }),
    instructions: s.string({ minLength: 8, maxLength: 4000 }),
    requiredOutput: s.string({ minLength: 2, maxLength: 500 }),
    inputs: s.optional(s.array(s.object({ taskId: s.string(), path: s.string() }), { maxItems: 10 })),
    script: s.optional(s.string({ maxLength: 8000 })),
  },
  handler: async (ctx, args) => {
    const m = await requireMachine(ctx, args.machineId);
    // Inputs are earlier tasks' captured files, resolved here from FeltDB. The worker receives their content, never a
    // host path, and a reference to a file that was not captured is refused before anything runs.
    const files: Array<{ name: string; content: string; from: string }> = [];
    for (const ref of args.inputs ?? []) {
      const src = await ctx.db.get(tasks, ref.taskId);
      // An input comes from this objective, or from the one it follows up (same thread): building on earlier work.
      const current = await ctx.db.get(objectives, m.objectiveId);
      if (!src || (src.objectiveId !== m.objectiveId && src.objectiveId !== current?.follows)) fail("NOT_FOUND", `No task ${ref.taskId} in this objective or the one it follows.`);
      const rel = ref.path.replace(/^\/?work\//, "").replace(/^\/+/, "");
      const [a] = await ctx.db.find(artifacts, { machineId: src.machineId, path: rel }, { limit: 1 });
      if (!a) fail("NOT_FOUND", `Task ${ref.taskId} has no captured file ${rel}.`);
      if (a.truncated) fail("FAILED_PRECONDITION", `${rel} is larger than 16 KB and cannot be passed as an input.`);
      files.push({ name: rel.split("/").pop()!, content: a.text, from: `${ref.taskId}:${rel}` });
    }
    const engine = args.script ? "script" : "fx";
    const id = await ctx.db.insert(tasks, {
      workspaceId: m.workspaceId,
      objectiveId: m.objectiveId,
      machineId: m.id,
      role: args.role,
      engine,
      instructions: args.instructions,
      requiredOutput: args.requiredOutput,
      ...(args.script ? { script: args.script } : {}),
      inputs: args.inputs ?? [],
      status: "running",
      files: [],
      createdAt: now(),
    });
    await ctx.db.patch(machines, m.id, { status: "busy" });
    ctx.afterCommit.work("fleet", "run", { taskId: id, machineId: m.id, engine, instructions: args.instructions, requiredOutput: args.requiredOutput, script: args.script ?? null, inputs: files }, { maxAttempts: 1 });
    await note(ctx, m.objectiveId, "task.assigned", { taskId: id, machineId: m.id, role: args.role, engine, inputs: files.map((f) => f.from) });
    return id;
  },
});

export const recordCheck = app.mutation({
  access: "fleet.operate",
  visibility: "internal",
  args: { machineId: s.string(), command: s.string({ minLength: 1, maxLength: 400 }) },
  handler: async (ctx, { machineId, command }) => {
    const m = await requireMachine(ctx, machineId);
    const [task] = await ctx.db.find(tasks, { machineId }, { orderBy: [{ field: "createdAt", direction: "desc" }], limit: 1 });
    const id = await ctx.db.insert(checks, { workspaceId: m.workspaceId, objectiveId: m.objectiveId, machineId, ...(task ? { taskId: task.id } : {}), command, status: "running", createdAt: now() });
    ctx.afterCommit.work("fleet", "check", { checkId: id, machineId, command }, { maxAttempts: 1 });
    await note(ctx, m.objectiveId, "check.started", { checkId: id, machineId, command });
    return id;
  },
});

export const recordRelease = app.mutation({
  access: "fleet.operate",
  visibility: "internal",
  args: { machineId: s.string() },
  handler: async (ctx, { machineId }) => {
    const m = await ctx.db.get(machines, machineId);
    if (!m) fail("NOT_FOUND", `No machine ${machineId}.`);
    if (m.status === "stopped" || m.status === "lost" || m.status === "error") return m.status;
    if (m.status === "busy") fail("FAILED_PRECONDITION", `Machine ${machineId} is running a task.`);
    ctx.afterCommit.work("fleet", "release", { machineId });
    await note(ctx, m.objectiveId, "machine.release", { machineId, by: actorOf(ctx).id });
    return m.status;
  },
});

export const machine = app.query({ access: "fleet.read", visibility: "internal", args: { id: s.string() }, handler: (ctx, { id }) => ctx.db.get(machines, id) });
export const task = app.query({ access: "fleet.read", visibility: "internal", args: { id: s.string() }, handler: (ctx, { id }) => ctx.db.get(tasks, id) });
export const check = app.query({ access: "fleet.read", visibility: "internal", args: { id: s.string() }, handler: (ctx, { id }) => ctx.db.get(checks, id) });

// ── EVE's actions ─────────────────────────────────────────────────────────────────────────────────────────────────

export const provision = app.action({
  access: "fleet.operate",
  args: { objectiveId: s.string(), role: s.string({ minLength: 2, maxLength: 40 }) },
  returns: s.object({ machineId: s.string(), status: s.string(), bootMs: s.optional(s.number()), uname: s.optional(s.string()), error: s.optional(s.string()) }),
  capability: { name: "fleet.machines.provision", description: "Boot an isolated unkernel Linux machine (aarch64 Alpine, 256 MiB) for one task. Role is a label: research, implementation, validation." },
  handler: async (ctx, args) => {
    const id = await ctx.runMutation(api.fleet.recordProvision, args);
    const m: any = await waitFor(ctx, () => ctx.runQuery(api.fleet.machine, { id }), (m: any) => m && m.status !== "booting", BOOT_WAIT_MS);
    return { machineId: id, status: m.status, ...(m.bootMs != null ? { bootMs: m.bootMs } : {}), ...(m.uname ? { uname: m.uname } : {}), ...(m.error ? { error: m.error } : {}) };
  },
});

export const run = app.action({
  access: "fleet.operate",
  args: {
    machineId: s.string(),
    role: s.string({ minLength: 2, maxLength: 40 }),
    instructions: s.string({ minLength: 8, maxLength: 4000 }),
    requiredOutput: s.string({ minLength: 2, maxLength: 500 }),
    inputs: s.optional(s.array(s.object({ taskId: s.string(), path: s.string() }), { maxItems: 10 })),
    script: s.optional(s.string({ maxLength: 8000 })),
  },
  returns: s.object({
    taskId: s.string(),
    status: s.string(),
    ok: s.optional(s.boolean()),
    exitCode: s.optional(s.nullable(s.number())),
    claim: s.optional(s.string()),
    error: s.optional(s.string()),
    files: s.array(s.string()),
    note: s.string(),
  }),
  capability: {
    name: "fleet.tasks.run",
    description:
      "Assign a task to the FX worker inside a ready machine and wait for it. inputs are earlier tasks' files ({ taskId, path }); they appear in /work/inputs. Returns the worker's claim and the files on disk: a claim is not acceptance. (`script` runs a shell script instead of FX: a deterministic worker, recorded as engine \"script\".)",
  },
  handler: async (ctx, args) => {
    const id = await ctx.runMutation(api.fleet.recordRun, args);
    const t: any = await waitFor(ctx, () => ctx.runQuery(api.fleet.task, { id }), (t: any) => t && t.status !== "running", RUN_WAIT_MS);
    return {
      taskId: id,
      status: t.status,
      ...(t.ok != null ? { ok: t.ok } : {}),
      ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
      ...(t.claim ? { claim: t.claim } : {}),
      ...(t.error ? { error: t.error } : {}),
      files: t.files ?? [],
      note: t.status === "running" ? "Still running: read fleet_objective_state later." : "The worker's claim is not acceptance. Read the required file and run it before you review.",
    };
  },
});

export const verify = app.action({
  access: "fleet.operate",
  args: { machineId: s.string(), command: s.string({ minLength: 1, maxLength: 400 }) },
  returns: s.object({ checkId: s.string(), exitCode: s.nullable(s.number()), stdout: s.string(), stderr: s.string(), status: s.string() }),
  capability: { name: "fleet.machines.verify", description: "Run a short shell command yourself inside the machine (cwd /work, no model credentials, 20 s limit). Its exit code and output are recorded as evidence." },
  handler: async (ctx, args) => {
    const id = await ctx.runMutation(api.fleet.recordCheck, args);
    const c: any = await waitFor(ctx, () => ctx.runQuery(api.fleet.check, { id }), (c: any) => c && c.status !== "running", CHECK_WAIT_MS);
    return { checkId: id, status: c.status, exitCode: c.exitCode ?? null, stdout: c.stdout ?? "", stderr: c.stderr ?? "" };
  },
});

export const release = app.action({
  access: "fleet.operate",
  args: { machineId: s.string() },
  returns: s.object({ machineId: s.string(), status: s.string() }),
  capability: { name: "fleet.machines.release", description: "Stop a machine. Its captured files stay readable." },
  handler: async (ctx, { machineId }) => {
    await ctx.runMutation(api.fleet.recordRelease, { machineId });
    const m: any = await waitFor(ctx, () => ctx.runQuery(api.fleet.machine, { id: machineId }), (m: any) => ["stopped", "lost", "error"].includes(m?.status), 15_000);
    return { machineId, status: m.status };
  },
});

// ── EVE's decisions ───────────────────────────────────────────────────────────────────────────────────────────────

export const review = app.mutation({
  access: "fleet.operate",
  args: { taskId: s.string(), decision: s.enum(["accept", "revise", "retry", "fail"]), notes: s.string({ maxLength: 2000 }) },
  returns: s.object({ taskId: s.string(), status: s.string() }),
  capability: { name: "fleet.tasks.review", description: "Record your decision on a finished task from the evidence you inspected: accept, revise, retry or fail, with the reason." },
  handler: async (ctx, { taskId, decision, notes }) => {
    const t = await ctx.db.get(tasks, taskId);
    if (!t) fail("NOT_FOUND", `No task ${taskId}.`);
    await requireRunning(ctx, t.objectiveId);
    if (t.status === "running") fail("FAILED_PRECONDITION", "The task is still running.");
    if (decision === "accept" && !t.files.length) fail("FAILED_PRECONDITION", "Nothing was captured from this task's machine, so there is nothing to accept.");
    const status = decision === "accept" ? "accepted" : decision === "fail" ? "failed" : decision;
    await ctx.db.patch(tasks, taskId, { status, review: { decision, notes, at: now() } });
    await note(ctx, t.objectiveId, "task.reviewed", { taskId, decision, notes: notes.slice(0, 400) });
    return { taskId, status };
  },
});

export const finish = app.mutation({
  access: "fleet.operate",
  args: { objectiveId: s.string(), accomplished: s.boolean(), summary: s.string({ minLength: 1, maxLength: 4000 }) },
  returns: s.object({ objectiveId: s.string(), status: s.string() }),
  capability: { name: "fleet.objective.finish", description: "Close the objective. accomplished: true is accepted only with an accepted task and a check that exited 0; otherwise say what is missing." },
  handler: async (ctx, { objectiveId, accomplished, summary }) => {
    await requireRunning(ctx, objectiveId);
    if (accomplished) {
      // The controller's verdict has to rest on evidence the fleet recorded, not on the controller's word.
      const accepted = await ctx.db.find(tasks, { objectiveId, status: "accepted" }, { limit: 1 });
      const passed = (await ctx.db.find(checks, { objectiveId, status: "done" })).filter((c: any) => c.exitCode === 0);
      if (!accepted.length || !passed.length) {
        fail("FAILED_PRECONDITION", "accomplished: true needs at least one accepted task and one check that exited 0 in this objective. Verify first, or finish with accomplished: false.");
      }
    }
    const status = accomplished ? "accomplished" : "incomplete";
    await ctx.db.patch(objectives, objectiveId, { status, accomplished, summary, finishedAt: now() });
    await releaseAll(ctx, objectiveId);
    await note(ctx, objectiveId, "objective.finished", { accomplished, summary: summary.slice(0, 600) });
    const o = await ctx.db.get(objectives, objectiveId);
    const counts = { tasks: (await ctx.db.find(tasks, { objectiveId })).length, checks: (await ctx.db.find(checks, { objectiveId })).length };
    if (o) await eveSays(ctx, o, `${accomplished ? "✅ Done, and verified" : "⚠️ Not accomplished"}: ${summary}\n\n${counts.tasks} task(s), ${counts.checks} command(s) I ran myself. The machines, files and outputs are under the request.`);
    return { objectiveId, status };
  },
});
