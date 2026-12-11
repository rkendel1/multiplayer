# Navigation (AppPort/ui/1)

Multiplayer publishes its own navigation so a host, such as Boundry Workplace, can link to it without keeping a
copy of its routes. It uses the existing AppPort/ui/1 contract (`@appport/protocol` 1.9.1, `ui.ts`). It adds no
other protocol.

## What is published

`GET /v1/ui` is served by the `ui` component (`components/ui.ts`) mounted on `/v1/` in `feltkit/app.ts`. It
answers only `/v1/ui`: other methods get 405, and other paths get 404. The data is in `src/navigation.ts`. The
document is anonymous, the same for every caller, and `Cache-Control: no-store`.

| Surface id | Title | Route | What it is |
|---|---|---|---|
| `conversations` | Conversations | `/` | The workspace's conversations, as every member opens them |
| `conversation` | Conversation | `/#/c` | The prefix of a conversation's address |

Navigation has one entry, `conversations`, in the group "Multiplayer". Every `capabilities` list is empty. No
workspace, conversation or person is named.

## A conversation's address

| Resource type | Address |
|---|---|
| `conversation` | `/#/c/<channelId>` |

`src/Workspace.tsx` reads the address:
- on load, the address wins over the conversation remembered in `sessionStorage`;
- on `hashchange`;
- while a conversation is open, the address is kept equal to it (`history.replaceState`), so it can be reloaded,
  shared and handed back.

`channelFromHash` accepts only `#/c/<id>`, where `<id>` decodes to `[A-Za-z0-9_-]{1,128}`.

**Following an address confers nothing.** The conversation is opened in the browser's current workspace, and the
server's conversation policy (`feltkit/_authz.ts`) decides whether the person may read it, as for every read.

The same answer is given for a conversation that is unknown, private to others, or in another workspace: the page
says "Conversation unavailable — It doesn't exist, or you're no longer a member. If it is in another workspace,
switch to that workspace first." The address keeps the id the person asked for. It is not replaced with another
conversation.

### A fix this slice needed

Before this slice, "Conversation unavailable" could never appear. In `Conversation` (`src/Workspace.tsx`) the
early return sat above `useState` and `useEvent`. When the server's error arrived, React threw "Rendered fewer
hooks than expected" and the page went blank.

The browser e2e found this by opening an unknown conversation by address. The return now comes after every hook.
The behaviour for readable conversations is unchanged.

## Handing a person back to Workplace

When the deployment names a Workplace (`WORKPLACE_ORIGIN`), the top bar shows **Workplace ↩**
(`data-testid="workplace-link"`).

- The origin comes from the `navigation:workplace` query (`feltkit/navigation.ts`, any authenticated person). It
  is configuration, never a request value, and is checked by `parseWorkplaceOrigin`:
  - https only, except http on loopback or `*.localhost`;
  - no credentials, path, query or fragment;
  - `none` or empty turns it off.
- In a conversation, the link carries its id and address:
  `<WORKPLACE_ORIGIN>/return/multiplayer?surface=conversation&type=conversation&id=<channelId>&route=/#/c/<channelId>`.
  It carries no conversation name, no message and no credential.

## Configuration

| Variable | Meaning | Default |
|---|---|---|
| `WORKPLACE_ORIGIN` | The Workplace this deployment hands people back to | unset: no link |

## Tests

`tests/navigation.test.ts` (5 tests) checks:
- the document is valid AppPort/ui/1 at this package's version;
- addresses parse to well-formed ids only;
- the return link carries the id and address and nothing else;
- unknown, private and foreign ids get the same `NOT_FOUND` through the real conversation policy;
- `navigation:workplace` answers from configuration.

The Workplace browser e2e runs against this server:
- a conversation is handed back and reopens;
- an unknown one shows "Conversation unavailable" with its own address kept.
