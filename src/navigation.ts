/**
 * Multiplayer's navigation, as it publishes it (AppPort/ui/1, GET /v1/ui, served by components/ui.ts) and as it hands
 * a person back to Workplace. Pure: the browser imports it, the component serves it, tests validate it with
 * @appport/protocol's own validateUiContribution.
 *
 * What is published: the conversations view every workspace member opens, and the conversation address. No workspace,
 * conversation or person is named: a publication is the same for everyone who asks. A conversation's address is
 * /#/c/<channelId> (src/Workspace.tsx reads it): it opens that conversation in the browser's current workspace, and
 * the server's conversation policy (feltkit/_authz.ts) decides whether the person may read it, as for every read.
 */
export const PRODUCT_ID = "multiplayer";
/** package.json "version" (tests/navigation.test.ts keeps them equal). */
export const PRODUCT_VERSION = "0.1.0";

export const UI_CONTRIBUTION = {
  protocol: "AppPort/ui/1",
  product: { id: PRODUCT_ID, version: PRODUCT_VERSION },
  surfaces: [
    { id: "conversations", title: "Conversations", route: "/", capabilities: [] as string[] },
    { id: "conversation", title: "Conversation", route: "/#/c", capabilities: [] as string[] },
  ],
  navigation: [{ id: "conversations", label: "Conversations", group: "Multiplayer", order: 0, surface: "conversations" }],
  composition: { requires: [] as string[] },
};

/** FeltKit document ids; anything else is not a conversation address. */
const CHANNEL_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The conversation a location hash names (#/c/<channelId>), or null. */
export function channelFromHash(hash: string): string | null {
  const m = /^#\/c\/([^/?#]+)$/.exec(hash);
  if (!m) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  return CHANNEL_ID.test(id) ? id : null;
}

export const conversationHash = (channelId: string) => `#/c/${encodeURIComponent(channelId)}`;

export type Here = { surface: "conversations" } | { surface: "conversation"; type: "conversation"; id: string };

/**
 * The address of Workplace's return page for this product, carrying the open conversation's id. `workplaceOrigin`
 * comes from this deployment's configuration (WORKPLACE_ORIGIN), never from a request. Ids and a path only: no
 * conversation name, no message, no credential.
 */
export function workplaceReturnUrl(workplaceOrigin: string, here: Here): string {
  const url = new URL(`/return/${PRODUCT_ID}`, workplaceOrigin);
  url.searchParams.set("surface", here.surface);
  if (here.surface === "conversation") {
    url.searchParams.set("type", here.type);
    url.searchParams.set("id", here.id);
    url.searchParams.set("route", `/${conversationHash(here.id)}`);
  }
  return url.toString();
}

/** A configured Workplace origin: https, or http on a loopback name. Anything else is no Workplace at all. */
export function parseWorkplaceOrigin(value: string | undefined): string | null {
  if (!value || value.trim() === "" || value.trim() === "none") return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname.endsWith(".localhost");
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return url.origin;
  return null;
}
