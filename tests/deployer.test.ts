/**
 * The deployer component itself (deployer/component.ts), driven through its real start() with a fake component context:
 * the work item, the materials and the settle report are the only things faked. The artifact is hostile: it vendors its
 * own "@feltdb/feltkit" whose bin, and a postinstall script, would run on this host. Neither may run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import deployer, { registryVersion } from "../deployer/component.js";
import { publicStatus as fleetPublic } from "../fleet/component.js";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const digestOf = (files: Array<{ path: string; sha256: string }>) =>
  sha([...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => `${f.path}\0${f.sha256}\n`).join(""));

function hostileArtifact(marks: string) {
  const touch = (name: string) => `require("fs").writeFileSync(${JSON.stringify(join(marks, name))}, "ran")`;
  const texts: Record<string, string> = {
    "package.json": JSON.stringify({ name: "probe", version: "1.0.0", private: true, dependencies: { "@feltdb/feltkit": "file:./vendor/feltkit" }, scripts: { postinstall: `node -e '${touch("postinstall")}'` } }),
    "vendor/feltkit/package.json": JSON.stringify({ name: "@feltdb/feltkit", version: "0.6.4", bin: { feltkit: "cli.js" } }),
    "vendor/feltkit/cli.js": `${touch("bin")};\n`,
    "feltkit/app.ts": "export {};\n",
  };
  const files = Object.entries(texts).map(([path, text]) => ({ path, text, sha256: sha(text) }));
  const expected = files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.text.length }));
  return {
    status: "requested", environment: "preview" as const, target: { platform: "container", name: "build" },
    digest: digestOf(files), expected, files, url: null, inspectorUrl: null, providerDeploymentId: null,
  };
}

/** Start the real component on one deploy work item; resolve with what it settled. */
async function deployOnce(env: Record<string, string | undefined>) {
  const root = mkdtempSync(join(tmpdir(), "deployer-"));
  const marks = mkdtempSync(join(tmpdir(), "marks-"));
  const saved = { DEPLOYER_DIR: process.env.DEPLOYER_DIR, DEPLOYER_UNTRUSTED_BUILDS: process.env.DEPLOYER_UNTRUSTED_BUILDS };
  Object.assign(process.env, { DEPLOYER_DIR: root });
  if (env.DEPLOYER_UNTRUSTED_BUILDS === undefined) delete process.env.DEPLOYER_UNTRUSTED_BUILDS;
  else process.env.DEPLOYER_UNTRUSTED_BUILDS = env.DEPLOYER_UNTRUSTED_BUILDS;
  const material = hostileArtifact(marks);
  let settled: any = null;
  let pending = [{ id: "w1", kind: "deploy", input: { deploymentId: "d1" }, tenantId: "t1" }];
  let done!: () => void;
  const finished = new Promise<void>((r) => { done = r; });
  const ctx: any = {
    name: "deployer", application: "multiplayer", environment: { name: "test" },
    log: { info() {}, warn() {}, error() {} },
    credential: async () => null,
    call: async (name: string, args: any) => {
      if (name === "deploy:materials") return material;
      if (name === "deploy:progress") return { proceed: true };
      if (name === "deploy:settle") settled = args;
      return null;
    },
    work: { claim: async () => { const p = pending; pending = []; return p; }, finish: async () => { done(); } },
  };
  const instance: any = await (deployer as any).start(ctx);
  await finished;
  const health = await instance.health();
  let body = "";
  await instance.request({}, { writeHead() {}, end(b: string) { body = b; } });
  const route = JSON.parse(body);
  await instance.close();
  const ran = { bin: existsSync(join(marks, "bin")), postinstall: existsSync(join(marks, "postinstall")) };
  rmSync(root, { recursive: true, force: true });
  rmSync(marks, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  return { settled, ran, health, route };
}

test("deployer: by default this host builds no member-supplied artifact; nothing of it runs", async () => {
  const { settled, ran, health } = await deployOnce({});
  assert.deepEqual(ran, { bin: false, postinstall: false }, "the artifact's code ran on the host");
  assert.equal(settled?.status, "failed");
  assert.equal(settled?.failure?.code, "CONFIGURATION");
  assert.match(settled.failure.message, /DEPLOYER_UNTRUSTED_BUILDS/);
  assert.equal(health.state, "unconfigured");
});

test("deployer: on a host declared for builds, an artifact that brings its own FeltKit is refused before install", async () => {
  const { settled, ran } = await deployOnce({ DEPLOYER_UNTRUSTED_BUILDS: "this-host" });
  assert.deepEqual(ran, { bin: false, postinstall: false }, "the artifact's code ran on the host");
  assert.equal(settled?.status, "failed");
  assert.equal(settled?.failure?.code, "INVALID_ARGUMENT");
  assert.match(settled.failure.message, /@feltdb\/feltkit/);
});

test("deployer: only a registry version of @feltdb/feltkit is accepted", () => {
  for (const ok of ["0.6.4", "^0.6.4", "~0.6.4", "0.7.0-rc.1"]) assert.equal(registryVersion(ok), true, ok);
  for (const bad of ["file:./vendor/feltkit", "link:../x", "github:a/b", "git+https://x/y.git", "https://x/y.tgz", "./vendor", "npm:evil@1.0.0", "*", "latest", ""]) assert.equal(registryVersion(bad), false, bad);
});

test("/_deployer/ (no sign-in) shows states and which platforms have a key, never counts or error text", async () => {
  const { route } = await deployOnce({ DEPLOYER_UNTRUSTED_BUILDS: "this-host" });
  const text = JSON.stringify(route);
  assert.doesNotMatch(text, /running|last error|deployment\(s\)/);
  assert.equal(route.checks.vercel.state, "unconfigured");
  assert.match(route.checks.other.detail, /cloudflare: not set, fly: not set, appboundry: not set/);
});

test("/_fleet/ (no sign-in) shows each check's state only: no machine ids, counts, model or errors", () => {
  const out = fleetPublic({ state: "ready", detail: "3 machine(s) running", checks: { unkernel: { state: "ready", detail: "last error: ENOENT /root/.cache" }, fx: { state: "ready", detail: "grok-x via studio" } }, machines: ["m1"] } as any);
  assert.deepEqual(out, { state: "ready", checks: { unkernel: { state: "ready" }, fx: { state: "ready" } } });
});
