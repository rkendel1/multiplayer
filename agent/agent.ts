import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";
import { feltkitControl } from "@feltdb/feltkit/agent";
import { deterministicModel } from "./lib/deterministic";

/**
 * EVE, the controller. It plans an objective into tasks, assigns each to an FX worker in its own unkernel machine,
 * and accepts work only from evidence. It has no shell, sandbox or web access of its own: everything it does goes
 * through the application's `fleet.*` capabilities, as itself, under the work grant of the person who gave it the
 * objective. Its sessions are stored in this application's FeltDB (the FeltDB World).
 *
 * The model, in order:
 *   EVE_MODEL=deterministic   a scripted controller (agent/lib/deterministic.ts): the same tools, machines,
 *                             authorization and evidence, with its choices fixed. The default with no key.
 *   XAI_API_KEY               xAI directly (EVE_MODEL, default grok-4.5)
 *   AI_GATEWAY_API_KEY        Vercel AI Gateway (EVE_MODEL, default xai/grok-4.5)
 */
function model() {
  const id = process.env.EVE_MODEL?.trim();
  if (id === "deterministic") return { model: deterministicModel, modelContextWindowTokens: 1_000_000 };
  if (process.env.XAI_API_KEY) {
    const xai = createOpenAICompatible({ name: "xai", baseURL: process.env.EVE_BASE_URL || "https://api.x.ai/v1", apiKey: process.env.XAI_API_KEY });
    return { model: xai.chatModel(id || "grok-4.5"), modelContextWindowTokens: 128_000 };
  }
  if (process.env.AI_GATEWAY_API_KEY) return { model: id || "xai/grok-4.5", modelContextWindowTokens: 128_000 };
  return { model: deterministicModel, modelContextWindowTokens: 1_000_000 };
}

export default defineAgent({
  model: defineDynamic(async () => model()),
  description: "Controller for FX implementers running inside unkernel machines.",
  defaultTools: false,
  reasoning: "low",
  // People steer EVE (pause, resume, interrupt, stop, updates) through FeltKit.
  control: feltkitControl(),
  // Sessions are evidence: their history stays in this application's FeltDB after they end.
  experimental: { workflow: { world: "@appport/eve-world-feltdb", retention: "default" } },
});
