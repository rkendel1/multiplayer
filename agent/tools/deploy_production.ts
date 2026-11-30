import { feltkitCapability } from "@feltdb/feltkit/eve";
import capabilities from "../lib/feltkit-capabilities.json" with { type: "json" };

// A production deployment by EVE waits for a person who may deploy to production to approve exactly this call.
export default feltkitCapability(capabilities["deploy.production"], {
  prompt: (input) => `Deploy task ${String(input.taskId)} to production on target ${String(input.targetId)}?`,
});
