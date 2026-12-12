import { fail, s } from "@feltdb/feltkit";
import { agentRequests, app, attachments, channelMembers, messages, participants, reactions, sharedObjects } from "./app.js";
import { EVE_HANDLE, requestFromMessage } from "./_foundry.js";
import { readableChannels, loadChannel, loadWorkspace } from "./_authz.js";
import { currentSeats, insertMessage, inWorkspace, joinChannel, PERSONALOS, ROOM_AGENT } from "./_ops.js";
import { mentionedHandles, record } from "./_util.js";

const PAGE = 60;

/** Messages and reactions shaped for the UI, with author names resolved once. */
async function present(ctx: any, list: any[], participantId: string) {
  const names = new Map<string, any>();
  const author = async (id: string) => {
    if (!names.has(id)) names.set(id, await ctx.db.get(participants, id));
    const p = names.get(id);
    return p ? { id: p.id, displayName: p.displayName, handle: p.handle, kind: p.kind } : { id, displayName: "Former member", handle: "unknown", kind: "human" };
  };
  const out = [];
  for (const m of list) {
    const rs = await ctx.db.find(reactions, { messageId: m.id });
    const grouped = new Map<string, { emoji: string; count: number; mine: boolean; names: string[] }>();
    for (const r of rs) {
      const g = grouped.get(r.emoji) ?? { emoji: r.emoji, count: 0, mine: false, names: [] as string[] };
      g.count++;
      g.mine ||= r.participantId === participantId;
      g.names.push((await author(r.participantId)).displayName);
      grouped.set(r.emoji, g);
    }
    let shared = null;
    if (m.sharedObjectId) {
      const o = await ctx.db.get(sharedObjects, m.sharedObjectId);
      if (o) shared = { id: o.id, kind: o.kind, title: o.title, tasks: o.tasks.length };
    }
    const deleted = Boolean(m.deletedAt);
    out.push({
      id: m.id, channelId: m.channelId, seq: m.seq, rootId: m.rootId ?? null, author: await author(m.authorId),
      text: deleted ? "" : m.text, deleted, createdAt: m.createdAt, editedAt: m.editedAt ?? null,
      replyCount: m.replyCount, lastReplyAt: m.lastReplyAt ?? null, mentions: m.mentions,
      attachments: deleted ? [] : m.attachments, reactions: [...grouped.values()], shared, objectiveId: m.objectiveId ?? null, deploymentId: m.deploymentId ?? null,
    });
  }
  return out;
}

/** The latest top-level messages in a conversation (or older ones, before `beforeSeq`). */
export const list = app.query({
  access: "messages.read",
  args: { channelId: s.string(), beforeSeq: s.optional(s.number()) },
  handler: async (ctx, { channelId, beforeSeq }) => {
    const { participant } = await loadChannel(ctx, channelId);
    const where: any[] = [{ field: "channelId", eq: channelId }, { field: "topLevel", eq: true }];
    if (beforeSeq !== undefined) where.push({ field: "seq", lt: beforeSeq });
    const page = await ctx.db.query(messages, { where, orderBy: [{ field: "seq", direction: "desc" }], limit: PAGE });
    const items = await present(ctx, page.records.reverse(), participant.id);
    return { items, hasMore: !page.exhausted || page.records.length === PAGE };
  },
});

/** A thread: the root message and every reply. */
export const thread = app.query({
  access: "messages.read",
  args: { rootId: s.string() },
  handler: async (ctx, { rootId }) => {
    const root = await ctx.db.get(messages, rootId);
    if (!root) fail("NOT_FOUND", "Message not found.");
    const { participant } = await loadChannel(ctx, root.channelId);
    const replies = await ctx.db.find(messages, { rootId }, { orderBy: [{ field: "seq", direction: "asc" }] });
    const [r, ...rest] = await present(ctx, [root, ...replies], participant.id);
    return { root: r!, replies: rest };
  },
});

const Attach = s.array(s.string(), { maxItems: 10 });

export const send = app.mutation({
  access: "messages.write",
  // Concurrent posts to one conversation contend on its sequence; re-run (the handler is pure FeltDB + afterCommit).
  retry: { sequenceConflicts: 3 },
  args: { channelId: s.string(), text: s.string({ maxLength: 8000 }), rootId: s.optional(s.string()), attachmentIds: s.optional(Attach), sharedObjectId: s.optional(s.string()) },
  returns: s.object({ id: s.string(), seq: s.number() }),
  capability: { name: "messages.post", description: "Post a message (or a thread reply) in a conversation the caller belongs to. @handles mention members." },
  handler: async (ctx, { channelId, text, rootId, attachmentIds, sharedObjectId }) => {
    const { channel, participant } = await loadChannel(ctx, channelId);
    const body = text.trim();
    if (!body && !attachmentIds?.length) fail("INVALID_ARGUMENT", "A message needs text or a file.");
    let root = null;
    if (rootId) {
      root = await ctx.db.get(messages, rootId);
      if (!root || root.channelId !== channelId) fail("NOT_FOUND", "Thread not found.");
      if (root.rootId) fail("INVALID_ARGUMENT", "Reply to the thread's first message.");
    }
    if (sharedObjectId) {
      const o = await ctx.db.get(sharedObjects, sharedObjectId);
      if (!o || o.channelId !== channelId) fail("NOT_FOUND", "Shared object not found in this conversation.");
    }
    // Files must have been uploaded into this conversation by this caller and not used yet.
    const files = [];
    for (const aid of attachmentIds ?? []) {
      const a = await ctx.db.get(attachments, aid);
      if (!a || a.channelId !== channelId || a.uploaderId !== participant.id || a.messageId) fail("NOT_FOUND", "Attachment not found.");
      files.push(a);
    }
    // Mentions resolve to workspace members only.
    const mentioned = [];
    for (const h of mentionedHandles(body)) {
      const [p] = await ctx.db.find(participants, { handle: h });
      if (p && (await inWorkspace(ctx, p))) mentioned.push(p);
    }
    const { id, seq, now } = await insertMessage(ctx, channel, participant.id, {
      text: body, root, mentions: mentioned.map((p) => p.id), sharedObjectId,
      attachments: files.map((f) => ({ id: f.id, name: f.name, size: f.size, contentType: f.contentType })),
    });
    for (const f of files) await ctx.db.patch(attachments, f.id, { messageId: id });
    // EVE is the room agent: `@eve <objective>` (or the older `@assistant`) asks it, recorded with this message.
    // The asker's session hands it to EVE; EVE answers in this message's thread (feltkit/foundry.ts).
    const eve = mentioned.find((p) => p.handle === EVE_HANDLE && p.kind === "agent")
      ?? (mentionedHandles(body).includes("assistant") && !mentioned.some((p) => p.handle === "assistant") ? (await ctx.db.find(participants, { handle: EVE_HANDLE }))[0] : undefined);
    if (eve && participant.kind === "human" && !participant.persona && (await inWorkspace(ctx, eve))) {
      await requestFromMessage(ctx, channel, { id, text: body }, participant, eve.id);
    }
    // For endpoints an operator registers in Studio (Services → Webhooks). Text leaves the app only
    // for public channels; private channels, DMs and groups send ids alone.
    ctx.afterCommit.webhooks.emit("message.posted", {
      workspaceId: channel.workspaceId, channelId, channelKind: channel.kind, messageId: id, seq, authorId: participant.id,
      ...(root ? { threadId: root.id } : {}), ...(channel.kind === "public" ? { text: body } : {}), at: now,
    });

    // A direct message to PersonalOS is a request to it, mention or not.
    const asked = [...mentioned];
    if (channel.kind === "dm" && participant.kind === "human" && !asked.some((p) => p.principalId === PERSONALOS)) {
      for (const m of await currentSeats(ctx, await ctx.db.find(channelMembers, { channelId }))) {
        const other = m.participantId !== participant.id ? await ctx.db.get(participants, m.participantId) : null;
        if (other?.principalId === PERSONALOS && (await inWorkspace(ctx, other))) asked.push(other);
      }
    }
    for (const p of asked) {
      if (p.id === participant.id) continue;
      if (p.kind === "agent") {
        // A person asking an agent: the agent must be in the conversation to read it. The person,
        // who can see the conversation, brings it in; the agent then works under its own identity.
        // Only the application's own agents (app.agent "assistant", "personalos") act on mentions.
        const agentName = p.principalId === ROOM_AGENT ? "assistant" : p.principalId === PERSONALOS ? "personalos" : null;
        if (participant.kind === "agent" || !agentName) continue; // agents do not trigger agents (no loops)
        await joinChannel(ctx, channel.workspaceId, channelId, p.id);
        const requestId = await ctx.db.insert(agentRequests, {
          workspaceId: channel.workspaceId, channelId, messageId: id, agentId: p.id, requestedBy: participant.id, prompt: body, status: "pending", createdAt: now,
          // PersonalOS: the lifecycle starts here, and the requester's time zone as their client reported it (FeltKit's caller context).
          ...(agentName === "personalos" ? { phase: "received", ...(ctx.auth.context.timeZone ? { timeZone: ctx.auth.context.timeZone } : {}) } : {}),
        });
        // Recorded with this transaction, run by FeltKit after the commit as the agent (feltkit/agents.ts, personalos.ts).
        ctx.afterCommit.agent(agentName, { requestId });
        await record(ctx, channel.workspaceId, participant.id, "agent.requested", `${participant.displayName} asked @${p.handle}: ${body.slice(0, 120)}`, id);
      } else if (!p.persona) {
        ctx.afterCommit.notifications.send({
          recipient: p.principalId, type: "mention", title: `${participant.displayName} mentioned you`,
          body: body.slice(0, 200), data: { workspaceId: channel.workspaceId, channelId, messageId: id }, idempotencyKey: `mention:${id}:${p.id}`,
        });
      }
    }
    return { id, seq };
  },
});

export const edit = app.mutation({
  access: "messages.write",
  args: { messageId: s.string(), text: s.string({ minLength: 1, maxLength: 8000 }) },
  handler: async (ctx, { messageId, text }) => {
    const m = await ctx.db.get(messages, messageId);
    if (!m) fail("NOT_FOUND", "Message not found.");
    await loadChannel(ctx, m.channelId);
    // Only the author: policy messages.edit.author (feltkit/policies.ts).
    if (m.deletedAt) fail("FAILED_PRECONDITION", "That message was deleted.");
    await ctx.db.patch(messages, messageId, { text: text.trim(), editedAt: Date.now() });
  },
});

/** Soft delete: the record stays (threads and reactions point at it); its text and files do not show. */
export const remove = app.mutation({
  access: "messages.write",
  args: { messageId: s.string() },
  handler: async (ctx, { messageId }) => {
    const m = await ctx.db.get(messages, messageId);
    if (!m) fail("NOT_FOUND", "Message not found.");
    // The author, or a workspace admin or owner: policy messages.remove.author-or-moderator (feltkit/policies.ts).
    const { participant } = await loadChannel(ctx, m.channelId);
    await ctx.db.patch(messages, messageId, { deletedAt: Date.now() });
    if (m.authorId !== participant.id) await record(ctx, m.workspaceId, participant.id, "message.moderated", `${participant.displayName} deleted a message`, messageId);
  },
});

/** Add or remove the caller's reaction. */
export const react = app.mutation({
  access: "messages.write",
  args: { messageId: s.string(), emoji: s.string({ minLength: 1, maxLength: 16 }) },
  returns: s.object({ added: s.boolean() }),
  handler: async (ctx, { messageId, emoji }) => {
    const m = await ctx.db.get(messages, messageId);
    if (!m || m.deletedAt) fail("NOT_FOUND", "Message not found.");
    const { participant } = await loadChannel(ctx, m.channelId);
    const [existing] = await ctx.db.find(reactions, { messageId, participantId: participant.id, emoji });
    if (existing) {
      await ctx.db.delete(reactions, existing.id);
      return { added: false };
    }
    await ctx.db.insert(reactions, { workspaceId: m.workspaceId, channelId: m.channelId, messageId, participantId: participant.id, emoji, createdAt: Date.now() });
    return { added: true };
  },
});

/**
 * Search the conversations the caller can read: every word, case- and accent-insensitive, newest
 * first (FeltKit's ctx.db.search). One bounded search per readable conversation, so a
 * conversation the caller cannot read is never searched; tenant-scoped and tracked live by FeltKit.
 */
export const search = app.query({
  access: "messages.read",
  args: { workspaceId: s.optional(s.string()), q: s.string({ minLength: 1, maxLength: 200 }) },
  handler: async (ctx, { q }) => {
    const { participant, role } = await loadWorkspace(ctx);
    const readable = new Map((await readableChannels(ctx, participant.id, role)).map((c) => [c.id, c]));
    const found = [];
    for (const channelId of readable.keys()) found.push(...(await ctx.db.search(messages, { text: q, where: { channelId }, limit: 50 })));
    const hits = found.filter((m) => !m.deletedAt).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50);
    const items = await present(ctx, hits, participant.id);
    return items.map((m) => {
      const c = readable.get(m.channelId)!;
      return { ...m, channel: { id: c.id, kind: c.kind, name: c.name } };
    });
  },
});

