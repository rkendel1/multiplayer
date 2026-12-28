/**
 * The fleet's health is asked every few seconds, anonymously too. Resolving the model records evidence, so health must
 * not resolve it on each ask (the store grew without end, and the health endpoint came to take longer than its probes).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fleet, { FX_CHECK_MS } from "../fleet/component.js";

test("fleet: repeated health checks resolve the model once per interval", async () => {
  mock.timers.enable({ apis: ["Date"], now: 0 });
  let resolved = 0;
  const ctx: any = {
    name: "fleet", application: "multiplayer", environment: { name: "test" },
    log: { info() {}, warn() {}, error() {} },
    model: async () => { resolved += 1; return null; },
    credential: async () => null,
    call: async () => null,
    work: { claim: async () => [], finish: async () => {} },
  };
  const instance: any = await (fleet as any).start(ctx);
  const ask = () => instance.request({}, { writeHead() {}, end() {} });
  try {
    await Promise.all([instance.health(), instance.health(), ask(), ask()]);
    assert.equal(resolved, 1, "concurrent and repeated asks share one answer");
    mock.timers.tick(FX_CHECK_MS - 1);
    await ask();
    assert.equal(resolved, 1);
    mock.timers.tick(1);
    assert.equal((await instance.health()).checks.fx.state, "unconfigured");
    assert.equal(resolved, 2, "and it is asked again after the interval");
  } finally {
    mock.timers.reset();
    await instance.close();
  }
});
