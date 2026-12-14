/**
 * Workspace membership lifecycle and conversation seats. FeltKit owns whether a membership is current (its generation,
 * read from the tenancy context); Teams only stores the generation a seat was granted in and honours a seat at the
 * member's current one. Every path that resolves a seat is exercised for a member removed and admitted again.
 */
import assert from "node:assert/strict";
import { api } from "../feltkit/_generated/api.js";
import { ADA, ALAN, GRACE, actor, joinAs, rejects, setup, wtest as test } from "./helpers.js";

const FLEET = { id: "component:fleet", type: "service" as const, displayName: "Fleet", roles: ["fleet"] };

/** Acme with Grace and Alan as members, EVE and Foundry enabled, a private room (Ada, Grace, Alan) with history. */
async function world() {
  const s = await setup();
  const by = await actor(s.t, s.ws, ADA);
  await s.t.tenancy!.addPrincipal(by, FLEET, "fleet");
  await s.t.tenancy!.addPrincipal(by, { id: `worker:eve-eve-${s.ws}`, type: "agent", displayName: "EVE" }, "eve");
  await s.ada.mutation(api.foundry.enable, {});
  const alan = await joinAs(s.t, s.ws, ADA, ALAN, "member");
  const graceId = (await s.grace.query(api.me.get))!.participant.id;
  const alanId = (await alan.query(api.me.get))!.participant.id;
  const priv = await s.ada.mutation(api.channels.create, { name: "leadership", kind: "private" });
  await s.ada.mutation(api.channels.addMembers, { channelId: priv, participantIds: [graceId, alanId] });
  return { ...s, alan, graceId, alanId, priv };
}

const generation = async (t: any, ws: string, id: string) => (await t.tenancy!.membership(ws, id))?.generation;

test("before removal: a member reads and works in the private rooms they were added to", async () => {
  const { t, ada, grace, priv } = await world();
  try {
    const { id: root } = await ada.mutation(api.messages.send, { channelId: priv, text: "the plan" });
    assert.ok((await grace.query(api.channels.list, {})).some((c: any) => c.id === priv && c.isMember));
    assert.equal((await grace.query(api.messages.list, { channelId: priv })).items[0].text, "the plan");
    assert.equal((await grace.query(api.messages.thread, { rootId: root })).root.id, root);
    assert.ok((await grace.query(api.messages.search, { q: "plan" })).some((m: any) => m.channelId === priv));
    await grace.mutation(api.messages.send, { channelId: priv, text: "agreed" });
  } finally { await t.close(); }
});

test("removed and admitted again: no path through Teams reaches the private room, its history, files, requests or objectives", async () => {
  const { t, ada, grace, ws, graceId, priv } = await world();
  try {
    const { id: root } = await ada.mutation(api.messages.send, { channelId: priv, text: "confidential plan" });
    const { id: mine } = await grace.mutation(api.messages.send, { channelId: priv, text: "grace was here" });
    await ada.mutation(api.messages.send, { channelId: priv, text: `@eve ${"Write add.sh that adds two integers, then validate it."}` });
    const objective = (await ada.query(api.foundry.list, {})).find((o: any) => o.channelId === priv);
    assert.ok(objective, "an objective in the private room");
    assert.ok((await grace.query(api.foundry.list, {})).some((o: any) => o.id === objective.id), "Grace sees it while she is in the room");
    assert.equal(await generation(t, ws, GRACE.id), 1);

    await t.tenancy!.remove(await actor(t, ws, ADA), GRACE.id);
    // Removal takes effect on the next call: no workspace, nothing readable.
    await rejects(grace.query(api.messages.list, { channelId: priv }), "FORBIDDEN");
    await ada.mutation(api.messages.send, { channelId: priv, text: "said while she was away" });

    const back = await joinAs(t, ws, ADA, GRACE, "member");
    assert.equal(await generation(t, ws, GRACE.id), 2, "re-admission is a new membership generation (FeltKit's)");
    assert.equal((await back.query(api.me.get))!.participant.id, graceId, "the same participant");

    // Reads.
    assert.ok(!(await back.query(api.channels.list, {})).some((c: any) => c.id === priv), "sidebar");
    await rejects(back.query(api.channels.get, { channelId: priv }), "NOT_FOUND");
    await rejects(back.query(api.messages.list, { channelId: priv }), "NOT_FOUND");
    await rejects(back.query(api.messages.thread, { rootId: root }), "NOT_FOUND");
    assert.ok(!(await back.query(api.messages.search, { q: "confidential" })).length, "search");
    assert.ok(!(await back.query(api.messages.search, { q: "away" })).length, "search finds nothing said while she was removed");
    await rejects(back.query(api.attachments.list, { channelId: priv }), "NOT_FOUND");
    await rejects(back.query(api.agents.requests, { channelId: priv }), "NOT_FOUND");
    assert.ok(!(await back.query(api.foundry.list, {})).some((o: any) => o.id === objective.id), "Foundry objectives");
    assert.equal(await back.query(api.foundry.detail, { id: objective.id }), null, "Foundry detail (null: as for anyone outside the room)");
    assert.ok(!JSON.stringify(await back.query(api.activity.list, {})).includes("leadership"), "the workspace activity log");
    // Writes, including on her own earlier message.
    await rejects(back.mutation(api.messages.send, { channelId: priv, text: "back door" }), "NOT_FOUND");
    await rejects(back.mutation(api.messages.edit, { messageId: mine, text: "edited" }), "NOT_FOUND");
    await rejects(back.mutation(api.messages.remove, { messageId: mine }), "NOT_FOUND");
    await rejects(back.mutation(api.messages.react, { messageId: root, emoji: "👍" }), "NOT_FOUND");
    await rejects(back.mutation(api.channels.markRead, { channelId: priv, seq: 99 }), "NOT_FOUND");
    await rejects(back.mutation(api.presence.typingIn, { channelId: priv, typing: true }), "NOT_FOUND");
    await rejects(back.mutation(api.channels.join, { channelId: priv }), "NOT_FOUND");
    await rejects(back.mutation(api.channels.addMembers, { channelId: priv, participantIds: [graceId] }), ["NOT_FOUND", "FORBIDDEN"]); // the role policy or the room
    // Others in the room no longer see her seat; the history she wrote stays the room's.
    assert.ok(!(await ada.query(api.channels.get, { channelId: priv })).members.some((m: any) => m.participantId === graceId));
    assert.ok((await ada.query(api.messages.list, { channelId: priv })).items.some((m: any) => m.text === "grace was here"));
  } finally { await t.close(); }
});

test("re-admission grants what the new decision grants: public channels by role, private rooms only when added again", async () => {
  const { t, ada, ws, graceId, priv, general } = await world();
  try {
    await t.tenancy!.remove(await actor(t, ws, ADA), GRACE.id);
    // Back as a guest: guests see only the conversations they are added to.
    const guest = await joinAs(t, ws, ADA, GRACE, "guest");
    const listed = (await guest.query(api.channels.list, {})).map((c: any) => c.id);
    assert.ok(!listed.includes(priv));
    const project = await ada.mutation(api.channels.create, { name: "project", kind: "private" });
    await ada.mutation(api.channels.addMembers, { channelId: project, participantIds: [graceId] });
    assert.ok((await guest.query(api.channels.list, {})).some((c: any) => c.id === project && c.isMember), "the room she was added to now");
    await rejects(guest.query(api.messages.list, { channelId: priv }), "NOT_FOUND");
    // Added to the old room again (a new decision by its admin): she reads it, at her current generation.
    await ada.mutation(api.messages.send, { channelId: priv, text: "welcome back" });
    await ada.mutation(api.channels.addMembers, { channelId: priv, participantIds: [graceId] });
    assert.ok((await guest.query(api.messages.list, { channelId: priv })).items.some((m: any) => m.text === "welcome back"));
    assert.ok((await ada.query(api.channels.get, { channelId: priv })).members.some((m: any) => m.participantId === graceId));
    void general;
  } finally { await t.close(); }
});

test("public channels after re-admission: readable by role; the default channels seat her again at the new generation", async () => {
  const { t, ws, general } = await world();
  try {
    await t.tenancy!.remove(await actor(t, ws, ADA), GRACE.id);
    const back = await joinAs(t, ws, ADA, GRACE, "member"); // joinAs calls me:ensure, which joins the default channels
    const g = (await back.query(api.channels.list, {})).find((c: any) => c.id === general);
    assert.ok(g?.isMember, "#general: a member again, by the default-channel rule");
    await back.mutation(api.messages.send, { channelId: general, text: "hello again" });
  } finally { await t.close(); }
});

test("other members are unaffected by someone else's removal and re-admission", async () => {
  const { t, ada, alan, ws, alanId, priv } = await world();
  try {
    await t.tenancy!.remove(await actor(t, ws, ADA), GRACE.id);
    await joinAs(t, ws, ADA, GRACE, "member");
    assert.equal(await generation(t, ws, ALAN.id), 1);
    assert.equal(await generation(t, ws, ADA.id), 1);
    await alan.mutation(api.messages.send, { channelId: priv, text: "still here" });
    assert.ok((await alan.query(api.channels.list, {})).some((c: any) => c.id === priv && c.isMember));
    assert.ok((await ada.query(api.channels.get, { channelId: priv })).members.some((m: any) => m.participantId === alanId));
    assert.ok((await ada.query(api.messages.list, { channelId: priv })).items.some((m: any) => m.text === "still here"));
  } finally { await t.close(); }
});

test("direct messages: a DM from before the removal is not readable after re-admission (no stale access)", async () => {
  const { t, ada, grace, ws, graceId } = await world();
  try {
    const dm = await ada.mutation(api.channels.openConversation, { participantIds: [graceId] });
    await ada.mutation(api.messages.send, { channelId: dm, text: "between us" });
    assert.equal((await grace.query(api.messages.list, { channelId: dm })).items[0].text, "between us");
    await t.tenancy!.remove(await actor(t, ws, ADA), GRACE.id);
    await ada.mutation(api.messages.send, { channelId: dm, text: "sent while she was removed" });
    const back = await joinAs(t, ws, ADA, GRACE, "member");
    assert.ok(!(await back.query(api.channels.list, {})).some((c: any) => c.id === dm));
    await rejects(back.query(api.messages.list, { channelId: dm }), "NOT_FOUND");
    // Opening the conversation with Ada again names the same DM (one per pair), and still does not seat her in it.
    const again = await back.mutation(api.channels.openConversation, { participantIds: [(await ada.query(api.me.get))!.participant.id] });
    assert.equal(again, dm);
    await rejects(back.query(api.messages.list, { channelId: dm }), "NOT_FOUND");
    // Ada keeps the conversation and its history.
    assert.equal((await ada.query(api.messages.list, { channelId: dm })).items.length, 2);
  } finally { await t.close(); }
});

test("concurrent removal and seating cannot leave a seat that survives into the next membership", async () => {
  for (let round = 0; round < 4; round++) {
    const { t, ada, ws, graceId } = await world();
    try {
      const room = await ada.mutation(api.channels.create, { name: `race-${round}`, kind: "private" });
      await ada.mutation(api.messages.send, { channelId: room, text: "inside" });
      const [, added] = await Promise.allSettled([
        t.tenancy!.remove(await actor(t, ws, ADA), GRACE.id),
        ada.mutation(api.channels.addMembers, { channelId: room, participantIds: [graceId] }),
      ]);
      if ((await t.tenancy!.membership(ws, GRACE.id)) !== null) await t.tenancy!.remove(await actor(t, ws, ADA), GRACE.id);
      const back = await joinAs(t, ws, ADA, GRACE, "member");
      assert.equal(await generation(t, ws, GRACE.id), 2, `round ${round}`);
      await rejects(back.query(api.messages.list, { channelId: room }), "NOT_FOUND");
      void added;
    } finally { await t.close(); }
  }
});

test("the seat's generation is FeltKit's: no function takes it as an argument", async () => {
  const { t, ada, ws, graceId, priv } = await world();
  try {
    await t.tenancy!.remove(await actor(t, ws, ADA), GRACE.id);
    const back = await joinAs(t, ws, ADA, GRACE, "member");
    await rejects(back.mutation(api.channels.join, { channelId: priv, generation: 1 } as any), ["INVALID_ARGUMENT", "NOT_FOUND"]);
    await rejects(ada.mutation(api.channels.addMembers, { channelId: priv, participantIds: [graceId], generation: 1 } as any), "INVALID_ARGUMENT");
    await rejects(back.query(api.messages.list, { channelId: priv, generation: 1 } as any), ["INVALID_ARGUMENT", "NOT_FOUND"]);
  } finally { await t.close(); }
});
