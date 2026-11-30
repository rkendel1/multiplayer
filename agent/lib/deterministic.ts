import { mockModel } from "eve/evals";

/**
 * EVE with its choices scripted (EVE_MODEL=deterministic, or no model key). Everything else is real: the
 * capabilities and their authorization under the person's grant, unkernel machines booted in this process, files
 * written inside the guests, inputs passed between machines from FeltDB, and commands whose exit codes and output
 * decide each review. Only the reasoning is fixed, and the workers are shell scripts (engine "script", shown as such)
 * instead of FX, so it needs no model key.
 *
 * It knows one objective: the add.sh example the composer offers. For anything else it reads the objective and
 * closes it as not accomplished, saying why. It never claims what the evidence does not show: the validation review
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
    if (!/add\.sh/.test(text) || !/findings\.md/.test(text)) {
      return finish(false, "The deterministic controller only plans the add.sh example. Give EVE a model (XAI_API_KEY or AI_GATEWAY_API_KEY) for other objectives. Nothing was run.");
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
