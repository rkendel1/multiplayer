/**
 * EVE, the room agent, against real FeltDB and real authorization. People ask EVE in a room (`@eve …`); the fleet
 * here is a test principal acting as component:fleet (the component's role and workspace membership), reporting what
 * a machine did, so the functions' rules are tested without booting machines. scripts/foundry-run.mjs drives the real
 * thing end to end (real EVE session, real unkernel machines).
 */
import assert from "node:assert/strict";
import { api } from "../feltkit/_generated/api.js";
import { ADA, ALAN, MALLORY, actor, rejects, setup, wtest as test } from "./helpers.js";

const FLEET = { id: "component:fleet", type: "service" as const, displayName: "Fleet", roles: ["fleet"] };
/** Run one of EVE's actions as a caller; results are read as the capability's published JSON. */
const act = (caller: any, fn: any, args: any): Promise<any> => caller.action(fn, args);

const TEXT = "Write add.sh that adds two integers, then validate it by running it.";

/** Acme with EVE (its worker, as FeltKit admits it) and the fleet added, and EVE's @eve profile. */
async function withEve() {
  const s = await setup();
  const by = await actor(s.t, s.ws, ADA);
  await s.t.tenancy!.addPrincipal(by, FLEET, "fleet");
  await s.t.tenancy!.addPrincipal(by, { id: `worker:eve-eve-${s.ws}`, type: "agent", displayName: "EVE" }, "eve");
  await s.ada.mutation(api.foundry.enable, {});
  return { ...s, fleet: s.t.as(FLEET as any, { tenant: s.ws }) };
}

/** A person asks EVE in a room; returns the message and the objective recorded with it. */
async function ask(caller: any, channelId: string, text = `@eve ${TEXT}`) {
  const { id: messageId } = await caller.mutation(api.messages.send, { channelId, text });
  const o = (await caller.query(api.foundry.list, {})).find((x: any) => x.messageId === messageId);
  return { messageId, id: o?.id as string, objective: o };
}

/** Act as the fleet until stopped: boot what is booting, finish what runs, answer checks (the component's reports). */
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
      await new Promise((r) => setTimeout(r, 30));
    }
  })();
  return async () => { stop = true; await loop; };
}

test("eve: @eve in a room records the request with the message; the room sees it, nobody else", async () => {
  const { t, ada, grace, mallory, malloryWs, general } = await withEve();
  try {
    const { id, messageId, objective } = await ask(grace, general);
    assert.ok(id, "an objective was recorded");
    assert.equal(objective.status, "requested");
    assert.equal(objective.text, TEXT, "the mention is not part of the objective");
    // The message carries it, so the room shows the request under it.
    const { items } = await ada.query(api.messages.list, { channelId: general });
    assert.equal(items.find((m: any) => m.id === messageId)!.objectiveId, id);
    assert.ok((await ada.query(api.foundry.detail, { id })), "a colleague in the room sees it");
    // Another workspace: it does not exist there, for people or for EVE's capabilities.
    assert.equal(await mallory.query(api.foundry.detail, { id }), null);
    await rejects(mallory.query(api.fleet.state, { objectiveId: id }), "NOT_FOUND");
    // A private room: members of the workspace who are not in it do not see what was asked there.
    const secret = await ada.mutation(api.channels.create, { name: "secret", kind: "private" });
    const hidden = await ask(ada, secret);
    assert.equal(await grace.query(api.foundry.detail, { id: hidden.id }), null);
    assert.ok(!(await grace.query(api.foundry.list, {})).some((o: any) => o.id === hidden.id));
    // EVE in a second workspace is the same @eve, and asking it there works the same way.
    const evil = await actor(t, malloryWs, MALLORY);
    await t.tenancy!.addPrincipal(evil, { id: `worker:eve-eve-${malloryWs}`, type: "agent", displayName: "EVE" }, "eve");
    await mallory.mutation(api.foundry.enable, {});
    const theirGeneral = (await mallory.query(api.channels.list, {})).find((c: any) => c.name === "general")!.id;
    const theirs = await ask(mallory, theirGeneral);
    assert.equal(theirs.objective?.status, "requested", "@eve resolves in every workspace EVE is in");
    assert.equal(await ada.query(api.foundry.detail, { id: theirs.id }), null);
    // A plain message, or one with no objective after the mention, asks nothing.
    assert.equal((await ask(ada, general, "thanks @eve")).id, undefined);
    assert.equal((await ask(ada, general, "lunch at noon?")).id, undefined);
  } finally { await t.close(); }
});

test("eve: @assistant asks EVE; only the asker hands it over, one at a time", async () => {
  const { t, ada, grace, general } = await withEve();
  try {
    const first = await ask(grace, general, `@assistant ${TEXT}`);
    assert.equal(first.objective.status, "requested", "@assistant is an alias of EVE");
    // EVE works under the asker's grant: nobody else may hand it over.
    await rejects(ada.mutation(api.foundry.claim, { id: first.id }), "FORBIDDEN");
    await grace.mutation(api.foundry.claim, { id: first.id });
    const second = await ask(ada, general);
    await rejects(ada.mutation(api.foundry.claim, { id: second.id }), "FAILED_PRECONDITION");
    // Stopping is the room's: a colleague can stop it, and EVE says so in the thread.
    await ada.mutation(api.foundry.stop, { id: first.id });
    const thread = await grace.query(api.messages.thread, { rootId: first.messageId });
    assert.match(thread.replies.at(-1)!.text, /Stopped by/);
    assert.equal(thread.replies.at(-1)!.author.handle, "eve");
    await ada.mutation(api.foundry.claim, { id: second.id });
  } finally { await t.close(); }
});

test("eve: a private room's objective, machines and files are hidden from people outside the room, EVE's tools included", async () => {
  const { t, ada, grace, fleet } = await withEve();
  try {
    const secret = await ada.mutation(api.channels.create, { name: "secret", kind: "private" });
    const { id } = await ask(ada, secret);
    await ada.mutation(api.foundry.claim, { id });
    const stopFleet = fakeFleet(fleet, id);
    let machineId = "";
    try {
      machineId = (await act(ada, api.fleet.provision, { objectiveId: id, role: "implementation" })).machineId;
      await act(ada, api.fleet.run, { machineId, role: "implementation", instructions: "Write add.sh that adds two integers.", requiredOutput: "add.sh" });
    } finally { await stopFleet(); }
    // Ada is in the room: she (and EVE, under her grant) reads all of it.
    assert.equal((await ada.query(api.fleet.state, { objectiveId: id })).objective.id, id);
    assert.equal((await ada.query(api.fleet.listArtifacts, { machineId }))[0].path, "add.sh");
    assert.equal((await ada.query(api.fleet.readArtifact, { machineId, path: "add.sh" })).text, "hello");
    // Grace is in the workspace, not the room: as with foundry.detail, none of it exists for her.
    await rejects(grace.query(api.fleet.state, { objectiveId: id }), "NOT_FOUND");
    await rejects(grace.query(api.fleet.listArtifacts, { machineId }), "NOT_FOUND");
    await rejects(grace.query(api.fleet.readArtifact, { machineId, path: "add.sh" }), "NOT_FOUND");
  } finally { await t.close(); }
});

test("eve: people outside a private room cannot operate its objective's machines, by id, through any fleet call", async () => {
  const { t, ada, grace, fleet } = await withEve();
  try {
    const secret = await ada.mutation(api.channels.create, { name: "secret", kind: "private" });
    const { id } = await ask(ada, secret);
    await ada.mutation(api.foundry.claim, { id });
    const stopFleet = fakeFleet(fleet, id);
    let machineId = "";
    let taskId = "";
    try {
      machineId = (await act(ada, api.fleet.provision, { objectiveId: id, role: "implementation" })).machineId;
      taskId = (await act(ada, api.fleet.run, { machineId, role: "implementation", instructions: "Write add.sh that adds two integers.", requiredOutput: "add.sh" })).taskId;
      // Grace (a member, not in the room) holds fleet.operate, but the machine, task and objective do not exist for her:
      // running a command there would read the private room's files.
      await rejects(act(grace, api.fleet.verify, { machineId, command: "cat /work/add.sh" }), "NOT_FOUND");
      await rejects(act(grace, api.fleet.run, { machineId, role: "implementation", instructions: "Print every file under /work.", requiredOutput: "out.txt" }), "NOT_FOUND");
      await rejects(act(grace, api.fleet.provision, { objectiveId: id, role: "intruder" }), "NOT_FOUND");
      await rejects(grace.mutation(api.fleet.review, { taskId, decision: "fail", notes: "sabotage" }), "NOT_FOUND");
      await rejects(grace.mutation(api.fleet.finish, { objectiveId: id, accomplished: false, summary: "closed by someone outside the room" }), "NOT_FOUND");
      await rejects(act(grace, api.fleet.release, { machineId }), "NOT_FOUND");
    } finally { await stopFleet(); }
    // Nothing she tried was recorded: one check-free objective, still running, one machine.
    const d = await ada.query(api.fleet.state, { objectiveId: id });
    assert.equal(d.objective.status, "running");
    assert.equal(d.checks.length, 0);
    assert.equal(d.machines.length, 1);
  } finally { await t.close(); }
});

test("eve: a person in the workspace without a profile yet sees no private room's objective", async () => {
  const { t, ada, ws } = await withEve();
  try {
    const secret = await ada.mutation(api.channels.create, { name: "secret", kind: "private" });
    const { id } = await ask(ada, secret);
    // Alan joins as a member and calls the API before ever entering the app (no me:ensure, so no participant).
    const { token } = await t.tenancy!.invite(await actor(t, ws, ADA), { email: "alan@example.com", role: "member" });
    await t.tenancy!.accept(token, ALAN, { allowAnyAddress: true });
    const alan = t.as(ALAN, { tenant: ws });
    assert.equal((await alan.query(api.foundry.list, {})).some((o: any) => o.id === id), false);
    assert.equal(await alan.query(api.foundry.detail, { id }), null, "detail answers null for an objective you may not see");
    await rejects(alan.query(api.fleet.state, { objectiveId: id }), "NOT_FOUND");
  } finally { await t.close(); }
});

test("eve: only the fleet reports what a machine did", async () => {
  const { t, ada, fleet, general } = await withEve();
  try {
    const { id } = await ask(ada, general);
    await ada.mutation(api.foundry.claim, { id });
    const stopFleet = fakeFleet(fleet, id);
    const m = await act(ada, api.fleet.provision, { objectiveId: id, role: "research" });
    await stopFleet();
    assert.equal(m.status, "ready");
    // A person (and so EVE, which acts under a person's grant) cannot forge a machine's report.
    await rejects(ada.mutation(api.reports.booted, { machineId: m.machineId, bootMs: 1, uname: "forged" }), "FORBIDDEN");
    await rejects(ada.mutation(api.reports.checked, { checkId: "x", exitCode: 0, stdout: "42", stderr: "", durationMs: 1 }), "FORBIDDEN");
  } finally { await t.close(); }
});

test("eve: success needs evidence, and EVE answers in the room's thread", async () => {
  const { t, ada, grace, fleet, general } = await withEve();
  try {
    const { id, messageId } = await ask(ada, general);
    await ada.mutation(api.foundry.claim, { id });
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
      const file = await ada.query(api.fleet.readArtifact, { machineId: m.machineId, path: "/work/add.sh" });
      assert.deepEqual([file.path, file.text], ["add.sh", "hello"]);
      assert.equal((await ada.mutation(api.fleet.finish, { objectiveId: id, accomplished: true, summary: "add.sh prints 42 for 2 40" })).status, "accomplished");
    } finally { await stopFleet(); }
    // EVE's verdict is in the thread of the message that asked, for everyone in the room.
    const thread = await grace.query(api.messages.thread, { rootId: messageId });
    const reply = thread.replies.at(-1)!;
    assert.equal(reply.author.handle, "eve");
    assert.match(reply.text, /Done, and verified: add\.sh prints 42/);
    // The journal recorded every step with who did it, in order.
    const d: any = await ada.query(api.foundry.detail, { id });
    const types = d.journal.map((e: any) => e.type);
    for (const step of ["objective.requested", "objective.started", "machine.provision", "machine.ready", "task.assigned", "task.finished", "task.reviewed", "check.started", "check.finished", "objective.finished"]) assert.ok(types.includes(step), `journal has ${step}`);
    assert.equal(d.journal.find((e: any) => e.type === "machine.ready").actor, "component:fleet");
    await t.restart();
    assert.equal(((await t.as(ADA, { tenant: d.objective.workspaceId }).query(api.foundry.detail, { id })) as any).objective.status, "accomplished", "durable across a restart");
  } finally { await t.close(); }
});

test("eve: inputs come from captured artifacts, never from a path EVE made up", async () => {
  const { t, ada, fleet, general } = await withEve();
  try {
    const { id } = await ask(ada, general);
    await ada.mutation(api.foundry.claim, { id });
    const stopFleet = fakeFleet(fleet, id);
    try {
      const a = await act(ada, api.fleet.provision, { objectiveId: id, role: "research" });
      const research = await act(ada, api.fleet.run, { machineId: a.machineId, role: "research", instructions: "Describe the interface.", requiredOutput: "findings.md" });
      const b = await act(ada, api.fleet.provision, { objectiveId: id, role: "implementation" });
      await rejects(act(ada, api.fleet.run, { machineId: b.machineId, role: "implementation", instructions: "Implement it from the findings.", requiredOutput: "add.sh", inputs: [{ taskId: research.taskId, path: "secrets.txt" }] }), "NOT_FOUND");
      const ok = await act(ada, api.fleet.run, { machineId: b.machineId, role: "implementation", instructions: "Implement it from the findings.", requiredOutput: "add.sh", inputs: [{ taskId: research.taskId, path: "findings.md" }] });
      assert.equal(ok.status, "awaiting_review");
      await ada.mutation(api.foundry.stop, { id });
      assert.equal((await ada.query(api.fleet.listArtifacts, { machineId: a.machineId }))[0].path, "findings.md", "files outlive their machine");
    } finally { await stopFleet(); }
  } finally { await t.close(); }
});
