import { s } from "@feltdb/feltkit";
import { activity, app, channels, messages, participants, sharedObjects } from "./app.js";
import { loadWorkspace, readableChannels } from "./_authz.js";

/** Entries about a conversation: shown only to those who can read that conversation (the room's rule, _authz.ts). */
const ROOM_SCOPED = new Set(["channel.created", "channel.left", "channel.members.added", "agent.requested", "agent.replied", "agent.plan.created", "message.moderated", "personalos.replied"]);

/** The workspace's audit trail of meaningful changes, newest first. Members only. */
export const list = app.query({
  access: "activity.read",
  args: { workspaceId: s.optional(s.string()) },
  handler: async (ctx) => {
    const { participant, role } = await loadWorkspace(ctx);
    const readable = new Set((await readableChannels(ctx, participant.id, role)).map((c) => c.id));
    // A subject is a room, a message in one, or an object shared in one; anything else about a conversation is not
    // shown (fail closed).
    const roomOf = async (subjectId?: string) => {
      if (!subjectId) return null;
      if (await ctx.db.get(channels, subjectId)) return subjectId;
      return (await ctx.db.get(messages, subjectId))?.channelId ?? (await ctx.db.get(sharedObjects, subjectId))?.channelId ?? null;
    };
    const page = await ctx.db.query(activity, { where: [], orderBy: [{ field: "at", direction: "desc" }], limit: 100 });
    const names = new Map<string, string>();
    const out = [];
    for (const a of page.records) {
      if (ROOM_SCOPED.has(a.type)) {
        const room = await roomOf(a.subjectId);
        if (!room || !readable.has(room)) continue;
      }
      if (!names.has(a.actorId)) names.set(a.actorId, (await ctx.db.get(participants, a.actorId))?.displayName ?? a.actorId);
      out.push({ id: a.id, type: a.type, summary: a.summary, actor: names.get(a.actorId)!, at: a.at, subjectId: a.subjectId ?? null });
    }
    return out;
  },
});
