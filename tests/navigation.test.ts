/**
 * Multiplayer's published navigation (AppPort/ui/1; src/navigation.ts, docs/NAVIGATION.md) and its conversation
 * address (#/c/<channelId>).
 *  - The document is valid under @appport/protocol's own validator, at this package's version, naming nothing.
 *  - A conversation address parses only to a well-formed id; anything else is no address.
 *  - The id a return link carries resolves only through the server's conversation policy: a member reads it, a
 *    non-member of a private conversation, another workspace and an unknown id all get the same NOT_FOUND.
 *  - navigation:workplace answers from configuration.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateUiContribution } from "@appport/protocol";
import { api } from "../feltkit/_generated/api.js";
import { channelFromHash, conversationHash, parseWorkplaceOrigin, PRODUCT_VERSION, UI_CONTRIBUTION, workplaceReturnUrl } from "../src/navigation.js";
import { rejects, setup, wtest as test } from "./helpers.js";

test("navigation: a valid AppPort/ui/1 document at this package's version", async () => {
  const doc = validateUiContribution(UI_CONTRIBUTION);
  assert.equal(doc.product.id, "multiplayer");
  assert.equal(PRODUCT_VERSION, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  assert.deepEqual(doc.surfaces.map((s) => [s.id, s.route, s.capabilities]), [["conversations", "/", []], ["conversation", "/#/c", []]]);
});

test("navigation: conversation addresses parse to well-formed ids only", async () => {
  assert.equal(channelFromHash("#/c/abc_123-X"), "abc_123-X");
  assert.equal(channelFromHash(conversationHash("k9")), "k9");
  for (const bad of ["", "#", "#board", "#/c/", "#/c/a/b", "#/c/a?x=1", "#/c/%E0%A4%A", "#/c/" + "a".repeat(129), "#/c/a%2Fb", "#/c/<script>", "#/x/abc"]) {
    assert.equal(channelFromHash(bad), null, bad);
  }
});

test("navigation: the return link carries the conversation id and its address, nothing else", async () => {
  const u = new URL(workplaceReturnUrl("https://workplace.example", { surface: "conversation", type: "conversation", id: "k9" }));
  assert.equal(u.origin + u.pathname, "https://workplace.example/return/multiplayer");
  assert.deepEqual(Object.fromEntries(u.searchParams), { surface: "conversation", type: "conversation", id: "k9", route: "/#/c/k9" });
  assert.equal(channelFromHash(u.searchParams.get("route")!.slice(1)), "k9");
  assert.deepEqual(Object.fromEntries(new URL(workplaceReturnUrl("https://workplace.example", { surface: "conversations" })).searchParams), { surface: "conversations" });
  assert.equal(parseWorkplaceOrigin("http://evil.example"), null);
  assert.equal(parseWorkplaceOrigin("http://workplace.localhost:3300/"), "http://workplace.localhost:3300");
});

test("navigation: an address resolves only through the conversation policy; unknown, private and foreign look the same", async () => {
  const { t, ada, grace, mallory, ws, general } = await setup();
  try {
    const priv = await ada.mutation(api.channels.create, { workspaceId: ws, name: "leadership", kind: "private" });
    const open = (who: any, hash: string) => who.query(api.channels.get, { channelId: channelFromHash(hash)! });
    assert.equal((await open(ada, conversationHash(priv))).name, "leadership");
    assert.equal((await open(grace, conversationHash(general))).id, general);
    const refusals: string[] = [];
    for (const [who, id] of [[grace, priv], [mallory, general], [ada, "doesnotexist0000"]] as const) {
      try { await open(who, conversationHash(id)); } catch (e: any) { refusals.push(`${e.code}:${e.message}`); continue; }
      assert.fail(`${id} resolved`);
    }
    assert.equal(new Set(refusals).size, 1, `one refusal for all: ${refusals.join(" | ")}`);
    assert.match(refusals[0]!, /^NOT_FOUND/);
    await rejects(t.query(api.channels.get, { channelId: general }), "UNAUTHORIZED");
  } finally { await t.close(); }
});

test("navigation:workplace answers from configuration", async () => {
  const saved = process.env.WORKPLACE_ORIGIN;
  const { t, ada } = await setup();
  try {
    delete process.env.WORKPLACE_ORIGIN;
    assert.deepEqual(await ada.query(api.navigation.workplace, {}), { origin: null });
    process.env.WORKPLACE_ORIGIN = "https://workplace.example";
    assert.deepEqual(await ada.query(api.navigation.workplace, {}), { origin: "https://workplace.example" });
    await rejects(t.query(api.navigation.workplace, {}), "UNAUTHORIZED");
  } finally {
    if (saved === undefined) delete process.env.WORKPLACE_ORIGIN; else process.env.WORKPLACE_ORIGIN = saved;
    await t.close();
  }
});
