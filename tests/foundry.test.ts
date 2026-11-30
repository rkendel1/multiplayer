/**
 * EVE Foundry against real FeltDB and real authorization. The fleet here is a test principal acting as
 * component:fleet (the same role and workspace membership as the component), reporting what a machine did, so the
 * functions' rules are tested without booting machines. scripts/foundry-run.mjs drives the real thing end to end.
 */
import assert from "node:assert/strict";
import { api } from "../feltkit/_generated/api.js";
import { ADA, actor, rejects, setup, wtest as test } from "./helpers.js";

const FLEET = { id: "component:fleet", type: "service" as const, displayName: "Fleet", roles: ["fleet"] };
/** Run one of EVE's actions as a caller; results are read as the capability's published JSON. */
const act = (caller: any, fn: any, args: any): Promise<any> => caller.action(fn, args);

const TEXT = "Write add.sh that adds two integers, then validate it by running it.";

async function withFleet() {
  const s = await setup();
  await s.t.tenancy!.addPrincipal(await actor(s.t, s.ws, ADA), FLEET, "fleet");
  return { ...s, fleet: s.t.as(FLEET as any, { tenant: s.ws }) };
}

/** Act as the fleet until `done`: boot what is booting, finish what runs, answer checks (the component's reports). */
function fakeFleet(fleet: any, objectiveId: string, opts: { stdout?: string; exitCode?: number } = {}) {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const d = await fleet.query(api.foundry.detail, { id: objectiveId });
      for (const m of d.machines.filter((m: any) => m.status === "booting")) await fleet.mutation(api.reports.booted, { machineId: m.id, bootMs: 80, uname: "Linux 7.3.4+ aarch64" });
      for (const t of d.tasks.filter((t: any) => t.status === "running")) {
        await fleet.mutation(api.reports.taskDone, { taskId: t.id, ok: true, exitCode: 0, durationMs: 12, claim: "done", files: [{ path: t.requiredOutput, bytes: 5, sha256: "a".repeat(64), text: "hello", truncated: false }] });
      }
      for (const c of d.checks.filter((c: any) => c.status === "running")) await fleet.mutation(api.reports.checked, { checkId: c.id, exitCode: opts.exitCode ?? 0, stdout: opts.stdout ?? "42\n", stderr: "", durationMs: 3 });
      for (const m of d.machines.filter((m: any) => m.status !== "stopped" && m.status !== "booting")) {
        if (!d.objective || d.objective.status !== "running") await fleet.mutation(api.reports.stopped, { machineId: m.id });
      }
      await new Promise((r) => setTimeout(r, 30));
    }
  })();
  return async () => { stop = true; await loop; };
}

test("foundry: one objective at a time, in its own workspace only", async () => {
  const { t, ada, grace, mallory } = await withFleet();
  try {
    const { id } = await ada.mutation(api.foundry.start, { text: TEXT });
    await rejects(grace.mutation(api.foundry.start, { text: TEXT }), "FAILED_PRECONDITION");
    assert.equal((await grace.query(api.foundry.list, {})).length, 1, "a colleague sees it");
    // Another workspace: the objective does not exist there, for people or for EVE's capabilities.
    assert.equal(await mallory.query(api.foundry.detail, { id }), null);
    assert.equal((await mallory.query(api.foundry.list, {})).length, 0);
    await rejects(mallory.query(api.fleet.state, { objectiveId: id }), "NOT_FOUND");
    await rejects(act(mallory, api.fleet.provision, { objectiveId: id, role: "research" }), ["NOT_FOUND", "FAILED_PRECONDITION"]);
  } finally { await t.close(); }
});

test("foundry: only the fleet reports what a machine did", async () => {
  const { t, ada, fleet } = await withFleet();
  try {
    const { id } = await ada.mutation(api.foundry.start, { text: TEXT });
    const stopFleet = fakeFleet(fleet, id);
    const m = await act(ada, api.fleet.provision, { objectiveId: id, role: "research" });
    await stopFleet();
    assert.equal(m.status, "ready");
    // A person (and so EVE, which acts under a person's grant) cannot forge a machine's report.
    await rejects(ada.mutation(api.reports.booted, { machineId: m.machineId, bootMs: 1, uname: "forged" }), "FORBIDDEN");
    await rejects(ada.mutation(api.reports.checked, { checkId: "x", exitCode: 0, stdout: "42", stderr: "", durationMs: 1 }), "FORBIDDEN");
  } finally { await t.close(); }
});

test("foundry: success needs evidence — an accepted task and a check that exited 0", async () => {
  const { t, ada, fleet } = await withFleet();
  try {
    const { id } = await ada.mutation(api.foundry.start, { text: TEXT });
    const stopFleet = fakeFleet(fleet, id);
    try {
      const m = await act(ada, api.fleet.provision, { objectiveId: id, role: "implementation" });
      const run = await act(ada, api.fleet.run, { machineId: m.machineId, role: "implementation", instructions: "Write add.sh that adds two integers.", requiredOutput: "add.sh" });
      assert.equal(run.status, "awaiting_review");
      assert.deepEqual(run.files, ["add.sh"]);
      assert.match(run.note, /not acceptance/);
      // Not yet: nothing accepted, nothing verified.
      await rejects(ada.mutation(api.fleet.finish, { objectiveId: id, accomplished: true, summary: "trust me" }), "FAILED_PRECONDITION");
      await ada.mutation(api.fleet.review, { taskId: run.taskId, decision: "accept", notes: "read add.sh" });
      await rejects(ada.mutation(api.fleet.finish, { objectiveId: id, accomplished: true, summary: "accepted but never ran it" }), "FAILED_PRECONDITION");
      const check = await act(ada, api.fleet.verify, { machineId: m.machineId, command: "sh add.sh 2 40" });
      assert.deepEqual([check.exitCode, check.stdout], [0, "42\n"]);
      // The artifact was captured into FeltDB and is readable by EVE's capability.
      const file = await ada.query(api.fleet.readArtifact, { machineId: m.machineId, path: "/work/add.sh" });
      assert.deepEqual([file.path, file.text], ["add.sh", "hello"]);
      const done = await ada.mutation(api.fleet.finish, { objectiveId: id, accomplished: true, summary: "add.sh prints 42 for 2 40" });
      assert.equal(done.status, "accomplished");
    } finally { await stopFleet(); }
    // The journal recorded every step with who did it, in order.
    const d: any = await ada.query(api.foundry.detail, { id });
    const types = d.journal.map((e: any) => e.type);
    for (const step of ["objective.started", "machine.provision", "machine.ready", "task.assigned", "task.finished", "task.reviewed", "check.started", "check.finished", "objective.finished"]) assert.ok(types.includes(step), `journal has ${step}`);
    assert.equal(d.journal.find((e: any) => e.type === "machine.ready").actor, "component:fleet");
    assert.deepEqual(d.journal.map((e: any) => e.seq), [...d.journal.map((e: any) => e.seq)].sort((a: number, b: number) => a - b));
    await t.restart();
    assert.equal(((await t.as(ADA, { tenant: d.objective.workspaceId }).query(api.foundry.detail, { id })) as any).objective.status, "accomplished", "durable across a restart");
  } finally { await t.close(); }
});

test("foundry: inputs come from captured artifacts, never from a path EVE made up", async () => {
  const { t, ada, fleet } = await withFleet();
  try {
    const { id } = await ada.mutation(api.foundry.start, { text: TEXT });
    const stopFleet = fakeFleet(fleet, id);
    try {
      const a = await act(ada, api.fleet.provision, { objectiveId: id, role: "research" });
      const research = await act(ada, api.fleet.run, { machineId: a.machineId, role: "research", instructions: "Describe the interface.", requiredOutput: "findings.md" });
      const b = await act(ada, api.fleet.provision, { objectiveId: id, role: "implementation" });
      await rejects(act(ada, api.fleet.run, { machineId: b.machineId, role: "implementation", instructions: "Implement it from the findings.", requiredOutput: "add.sh", inputs: [{ taskId: research.taskId, path: "secrets.txt" }] }), "NOT_FOUND");
      const ok = await act(ada, api.fleet.run, { machineId: b.machineId, role: "implementation", instructions: "Implement it from the findings.", requiredOutput: "add.sh", inputs: [{ taskId: research.taskId, path: "findings.md" }] });
      assert.equal(ok.status, "awaiting_review");
      // Stopping releases the machines; their files stay.
      await ada.mutation(api.foundry.stop, { id });
      assert.equal((await ada.query(api.fleet.listArtifacts, { machineId: a.machineId }))[0].path, "findings.md");
    } finally { await stopFleet(); }
  } finally { await t.close(); }
});
