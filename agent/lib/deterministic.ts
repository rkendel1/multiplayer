import { mockModel } from "eve/evals";

/**
 * EVE with its choices scripted (EVE_MODEL=deterministic, or no model key). Everything else is real: the
 * capabilities and their authorization under the person's grant, unkernel machines booted in this process, files
 * written inside the guests, inputs passed between machines from FeltDB, and commands whose exit codes and output
 * decide each review. Only the reasoning is fixed, and the workers are shell scripts (engine "script", shown as such)
 * instead of FX, so it needs no model key.
 *
 * It knows two objectives: the add.sh example, and "build, verify and deploy" for a small FeltKit app (the launch
 * countdown), including a follow-up in the same thread that fixes it and redeploys. For anything else it reads the
 * objective and closes it as not accomplished, saying why. It never claims what the evidence does not show: the validation review
 * compares the observed output with the expected lines, and the verdict follows that comparison.
 */
type Result = { name: string; output: unknown; isError: boolean };

const RESEARCH = `cat > findings.md <<'EOF'
# add.sh: interface

- Usage: \`sh add.sh A B\`
- A and B are integers and may be negative (for example -3).
- Prints A + B and a newline on stdout, and exits 0.
- With anything but two arguments: a usage line on stderr, exit 2.
- Examples: \`2 40\` prints 42, \`0 0\` prints 0, \`-3 5\` prints 2.
EOF
echo "wrote findings.md ($(wc -l < findings.md) lines)"`;

const IMPLEMENT = `test -s inputs/findings.md || { echo "inputs/findings.md is missing" >&2; exit 1; }
grep -q "negative" inputs/findings.md && echo "read the interface: negative numbers are in scope"
cat > add.sh <<'EOF'
#!/bin/sh
# Adds two integers (see findings.md). POSIX shell arithmetic handles negative numbers.
if [ "$#" -ne 2 ]; then echo "usage: add.sh A B" >&2; exit 2; fi
echo $(( $1 + $2 ))
EOF
chmod +x add.sh && echo "wrote add.sh"`;

const VALIDATE = `{ echo "# Validation of add.sh"; echo; for p in "2 40" "0 0" "-3 5"; do echo "- add.sh $p -> $(sh inputs/add.sh $p)"; done; } > validation.md
cat validation.md`;

const CASES = "sh inputs/add.sh 2 40; sh inputs/add.sh 0 0; sh inputs/add.sh -3 5";
const EXPECTED = "42\n0\n2";

function value(r: Result | undefined): any {
  let v: any = r?.output;
  if (v && typeof v === "object" && "type" in v && "value" in v) v = v.value;
  if (typeof v === "string") {
    try { return JSON.parse(v); } catch { return v; }
  }
  return v;
}

export const deterministicModel = mockModel({
  modelId: "eve-deterministic",
  provider: "foundry",
  respond: ({ toolResults, lastUserMessage }) => {
    const objectiveId = /Objective (\S+?):/.exec(lastUserMessage ?? "")?.[1];
    if (!objectiveId) return "I need an objective in the form \"Objective <id>: <text>\".";
    const results = toolResults as readonly Result[];
    const last = results.at(-1);
    const called = (name: string) => results.filter((r) => r.name === name);
    const finish = (accomplished: boolean, summary: string) => ({ toolCalls: [{ name: "fleet_objective_finish", input: { objectiveId, accomplished, summary } }] });

    if (called("fleet_objective_finish").length) {
      const f = called("fleet_objective_finish")[0];
      return f.isError ? `Closing was refused: ${JSON.stringify(f.output).slice(0, 300)}` : `Done. ${value(f)?.status === "accomplished" ? "Validation was accepted on observed output." : "The objective is not accomplished; see the summary."} (Deterministic controller: scripted choices, real machines and evidence.)`;
    }
    if (last?.isError) return finish(false, `Stopped: ${last.name} was refused or failed: ${JSON.stringify(last.output).slice(0, 600)}`);

    const step = results.length;
    if (step === 0) return { toolCalls: [{ name: "fleet_objective_state", input: { objectiveId } }] };
    const text = String(value(results[0])?.objective?.text ?? "");
    if (/deploy/i.test(text)) return deployPlan(objectiveId, results, value(results[0]), finish);
    if (!/add\.sh/.test(text) || !/findings\.md/.test(text)) {
      return finish(false, "The deterministic controller plans two examples: the add.sh script, and building, verifying and deploying the launch countdown app. Give EVE a model (XAI_API_KEY or AI_GATEWAY_API_KEY) for other objectives. Nothing was run.");
    }

    // research → implementation → validation, each in its own machine; each step reads the previous result.
    const plan: Array<(r: (i: number) => any) => any> = [
      () => ({ name: "fleet_machines_provision", input: { objectiveId, role: "research" } }),
      (r) => ({ name: "fleet_tasks_run", input: { machineId: r(1).machineId, role: "research", instructions: "Describe the interface of add.sh in findings.md, including a negative number.", requiredOutput: "findings.md", script: RESEARCH } }),
      (r) => ({ name: "fleet_artifacts_list", input: { machineId: r(1).machineId } }),
      (r) => ({ name: "fleet_artifacts_read", input: { machineId: r(1).machineId, path: "findings.md" } }),
      (r) => ({ name: "fleet_tasks_review", input: { taskId: r(2).taskId, decision: /negative/.test(r(4).text ?? "") ? "accept" : "revise", notes: `findings.md is ${r(4).bytes} bytes (sha256 ${String(r(4).sha256).slice(0, 12)}…) and ${/negative/.test(r(4).text ?? "") ? "covers negative numbers" : "does not cover negative numbers"}.` } }),
      (r) => ({ name: "fleet_machines_release", input: { machineId: r(1).machineId } }),
      () => ({ name: "fleet_machines_provision", input: { objectiveId, role: "implementation" } }),
      (r) => ({ name: "fleet_tasks_run", input: { machineId: r(7).machineId, role: "implementation", instructions: "Implement add.sh from the interface in inputs/findings.md.", requiredOutput: "add.sh", inputs: [{ taskId: r(2).taskId, path: "findings.md" }], script: IMPLEMENT } }),
      (r) => ({ name: "fleet_artifacts_read", input: { machineId: r(7).machineId, path: "add.sh" } }),
      (r) => ({ name: "fleet_machines_verify", input: { machineId: r(7).machineId, command: "sh add.sh 2 40" } }),
      (r) => ({ name: "fleet_tasks_review", input: { taskId: r(8).taskId, decision: r(10).exitCode === 0 && String(r(10).stdout).trim() === "42" ? "accept" : "fail", notes: `sh add.sh 2 40 → exit ${r(10).exitCode}, stdout ${JSON.stringify(String(r(10).stdout).trim())} (expected "42").` } }),
      (r) => ({ name: "fleet_machines_release", input: { machineId: r(7).machineId } }),
      () => ({ name: "fleet_machines_provision", input: { objectiveId, role: "validation" } }),
      (r) => ({ name: "fleet_tasks_run", input: { machineId: r(13).machineId, role: "validation", instructions: "Execute add.sh for 2 40, 0 0 and -3 5 and write validation.md with the observed lines.", requiredOutput: "validation.md", inputs: [{ taskId: r(8).taskId, path: "add.sh" }], script: VALIDATE } }),
      (r) => ({ name: "fleet_artifacts_read", input: { machineId: r(13).machineId, path: "validation.md" } }),
      (r) => ({ name: "fleet_machines_verify", input: { machineId: r(13).machineId, command: CASES } }),
      (r) => {
        const ok = r(16).exitCode === 0 && String(r(16).stdout).trim() === EXPECTED;
        return { name: "fleet_tasks_review", input: { taskId: r(14).taskId, decision: ok ? "accept" : "fail", notes: `Ran the three cases myself: exit ${r(16).exitCode}, output ${JSON.stringify(String(r(16).stdout).trim())}; expected ${JSON.stringify(EXPECTED)}.` } };
      },
      (r) => ({ name: "fleet_machines_release", input: { machineId: r(13).machineId } }),
    ];
    const r = (i: number) => value(results[i]);
    if (step <= plan.length) return { toolCalls: [plan[step - 1](r)] };
    const verdict = r(17);
    const ok = verdict?.status === "accepted";
    return finish(ok, ok
      ? `add.sh adds two integers. Research (findings.md) was accepted; the implementation was built from that file and passed "sh add.sh 2 40" → 42; validation ran 2 40, 0 0 and -3 5 and observed 42, 0, 2, as expected (validation.md).`
      : `Validation did not show the expected output: ${String(r(16)?.stdout ?? "").trim() || "no output"} (expected 42, 0, 2).`);
  },
});

// ── Build, verify and deploy (and redeploy) a FeltKit application ─────────────────────────────────────────────────

/** A small FeltKit application, written by a script worker: what FeltKit's deployment deploys. */
const APP_FILES: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "launch-countdown", private: true, version: "0.1.0", type: "module",
    scripts: { dev: "feltkit dev", build: "feltkit build", start: "feltkit start" },
    dependencies: { "@feltdb/feltkit": "0.5.4", react: "19.3.1", "react-dom": "19.3.1" },
    devDependencies: { "@vitejs/plugin-react": "6.3.0", vite: "8.3.8" },
  }, null, 2),
  "feltkit/app.ts": `import { feltkit, s } from "@feltdb/feltkit";

export const app = feltkit({ name: "launch-countdown", roles: { visitor: ["countdown.read"] } });
export const launches = app.collection("launches", { name: s.string(), at: s.number() });

/** The next launch, for anyone. */
export const next = app.query({ access: "public", handler: async (ctx) => (await ctx.db.find(launches, {}, { limit: 1 }))[0] ?? null });
`,
  "index.html": `<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Launch countdown</title></head>
  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>
</html>
`,
  "src/main.tsx": `import { createRoot } from "react-dom/client";

function App() {
  return (
    <main style={{ fontFamily: "system-ui", padding: 24 }}>
      <nav style={{ display: "flex", gap: 24, whiteSpace: "nowrap" }}><a href="#launch">Launch</a><a href="#team">Team</a><a href="#faq">FAQ</a><a href="#press">Press</a></nav>
      <h1>Launch countdown</h1>
      <p>Built by EVE's workers in unkernel machines, deployed with FeltKit.</p>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
`,
  "vite.config.ts": `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({ plugins: [react()] });
`,
};

const heredocs = (files: Record<string, string>) =>
  Object.entries(files).map(([path, text]) => `mkdir -p "$(dirname '${path}')"\ncat > '${path}' <<'EVE_EOF'\n${text.replace(/\n$/, "")}\nEVE_EOF`).join("\n");

const BUILD_APP = `${heredocs(APP_FILES)}\necho "wrote $(find . -type f -not -path './inputs/*' -not -path './fxhome/*' -not -name sanitizer.log | wc -l) files of a FeltKit app"`;

/** The fix a follow-up asks for: the navigation wraps on small screens instead of overflowing. */
const FIX_APP = `mkdir -p feltkit src
for f in package.json index.html vite.config.ts; do cp "inputs/$f" "$f"; done
cp inputs/app.ts feltkit/app.ts && cp inputs/main.tsx src/main.tsx
sed -i 's/display: "flex", gap: 24, whiteSpace: "nowrap"/display: "flex", flexWrap: "wrap", gap: 12/' src/main.tsx
grep -q 'flexWrap: "wrap"' src/main.tsx && echo "navigation now wraps on narrow screens"`;

const STRUCTURE = `test -f package.json && grep -q '"@feltdb/feltkit"' package.json && test -f feltkit/app.ts && grep -q 'feltkit(' feltkit/app.ts && test -f index.html && test -f src/main.tsx && grep -q 'createRoot' src/main.tsx && echo "FeltKit app structure: ok"`;
const NAV_FIXED = `${STRUCTURE} && grep -q 'flexWrap: "wrap"' src/main.tsx && echo "navigation wraps: ok"`;

/**
 * The deploy objective, as tool calls in order. A follow-up (the objective names the one it follows) builds on that
 * objective's accepted files as inputs, fixes the navigation, verifies the fix, and redeploys.
 */
function deployPlan(objectiveId: string, results: readonly Result[], first: any, finish: (ok: boolean, summary: string) => any) {
  const step = results.length;
  const r = (i: number) => value(results[i]);
  const follows: string | undefined = first?.follows;
  // A follow-up reads the earlier objective first (call 1); its accepted task is the one to build on.
  const base = follows ? 1 : 0;
  if (follows && step === 1) return { toolCalls: [{ name: "fleet_objective_state", input: { objectiveId: follows } }] };
  const earlier = follows ? r(1) : null;
  const prior = earlier?.tasks?.find((t: any) => t.review === "accept" && t.files?.includes("package.json"));
  if (follows && !prior) return finish(false, `The objective this follows (${follows}) has no accepted FeltKit app to build on.`);
  const fix = Boolean(follows);
  const inputs = fix ? ["package.json", "feltkit/app.ts", "index.html", "src/main.tsx", "vite.config.ts"].map((path) => ({ taskId: prior.taskId ?? prior.id, path })) : undefined;
  const plan: Array<() => any> = [
    () => ({ name: "fleet_machines_provision", input: { objectiveId, role: "implementation" } }),
    () => ({ name: "fleet_tasks_run", input: { machineId: r(base + 1).machineId, role: "implementation", instructions: fix ? "Fix the navigation so it wraps on small screens; keep everything else as it was in the inputs." : "Write the launch countdown as a small FeltKit application.", requiredOutput: "package.json, feltkit/app.ts, index.html, src/main.tsx, vite.config.ts", ...(inputs ? { inputs } : {}), script: fix ? FIX_APP : BUILD_APP } }),
    () => ({ name: "fleet_artifacts_list", input: { machineId: r(base + 1).machineId } }),
    () => ({ name: "fleet_machines_verify", input: { machineId: r(base + 1).machineId, command: fix ? NAV_FIXED : STRUCTURE } }),
    () => {
      const c = r(base + 4);
      const ok = c.exitCode === 0;
      return { name: "fleet_tasks_review", input: { taskId: r(base + 2).taskId, decision: ok ? "accept" : "fail", notes: `${fix ? "Fix" : "Structure"} check exited ${c.exitCode}: ${JSON.stringify(String(c.stdout).trim())}. ${(r(base + 3) ?? []).length} files captured with their SHA-256.` } };
    },
    () => ({ name: "fleet_machines_release", input: { machineId: r(base + 1).machineId } }),
    () => ({ name: "deploy_targets", input: {} }),
    () => {
      const targets = (r(base + 7) ?? []) as any[];
      const target = targets.find((t) => t.preview);
      if (!target) return null;
      return { name: "deploy_check", input: { taskId: r(base + 2).taskId } };
    },
    () => {
      const target = ((r(base + 7) ?? []) as any[]).find((t) => t.preview);
      if (!r(base + 8)?.deployable) return null;
      return { name: "deploy_preview", input: { taskId: r(base + 2).taskId, targetId: target.id } };
    },
  ];
  const k = step - base - 1;
  if (k < plan.length) {
    const call = plan[k]();
    if (call) return { toolCalls: [call] };
    if (k === 7) return finish(false, "There is no deploy target with previews in this workspace. An admin adds one (Vercel is preferred); the app is built and verified, and nothing was deployed.");
    return finish(false, `The app is not deployable: ${r(base + 8)?.reason ?? "unknown reason"}`);
  }
  const d = r(base + 9);
  if (d?.status === "ready") return finish(true, `${fix ? "Fixed the navigation (it wraps on small screens), verified it, and redeployed" : "Built the launch countdown as a FeltKit app, verified its structure, and deployed it"}: preview ready on ${d.target} (${d.platform}) at ${d.url}${d.providerDeploymentId ? `, deployment ${d.providerDeploymentId}` : ""}.`);
  if (d?.status === "built") return finish(true, `Built and verified; FeltKit built the ${d.platform} artifact for ${d.target} (artifact-only target: run it with its DEPLOY.md).`);
  return finish(false, `The deployment did not succeed: ${d?.status ?? "no answer"}${d?.failure ? ` (${d.failure.code}: ${d.failure.message})` : ""}. The app itself is built and verified.`);
}
