import { eveChannel } from "eve/channels/eve";
import { feltkitAuth } from "@feltdb/feltkit/eve";

// Only people FeltKit has signed in reach this agent, through the application (/eve/eve/…), each with their
// roles and a work grant. There is no other way in.
export default eveChannel({ auth: [feltkitAuth()] });
