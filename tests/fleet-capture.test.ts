/**
 * The fleet's host-side capture of a machine's /work (fleet/component.ts). A guest can create symlinks in /work that
 * land on the host as real links with any absolute target; capture must never follow them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture } from "../fleet/component.js";

test("fleet: capture stores the worker's files and never follows a link out of the machine", () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-"));
  const work = join(root, "work");
  const outside = join(root, "host");
  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "HOST-ONLY-CANARY");
  writeFileSync(join(work, "src", "app.ts"), "export {};\n");
  symlinkSync(join(outside, "secret.txt"), join(work, "leak.txt"));
  symlinkSync(outside, join(work, "hostdir"));
  symlinkSync("src/app.ts", join(work, "relative-link.ts"));
  try {
    const files = capture(work);
    assert.deepEqual(files.map((f) => f.path), ["src/app.ts"]);
    assert.ok(!JSON.stringify(files).includes("HOST-ONLY-CANARY"), "a host file was captured through a link");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
