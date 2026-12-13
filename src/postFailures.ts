// Posts the bot makes on its own, and the last time each couldn't go out for a reason someone can fix in Settings, so
// the web UI and /setup show can say so instead of it sitting in the log

import { DiscordAPIError, type MessageCreateOptions, type SendableChannels } from 'discord.js';
import { db, setKv } from './db.ts';
import { setting } from './settings.ts';

export const POSTS = {
  hopOn: 'Hop-on ping',
  sessionRecap: 'Session recap',
  weekly: 'Weekly leaderboard',
  recap: 'Monthly recap',
  sales: 'Daily sale post',
  bundles: 'Bundle post',
  freeGames: 'Free game post',
  patchNotes: 'Patch notes',
} as const;
export type Post = keyof typeof POSTS;

// Discord's refusals a setting can fix: the channel is gone, or the bot is missing access or a permission there
const FIXABLE = new Set([10003, 50001, 50013]);

const PREFIX = 'post_failed:';
const keyOf = (guildId: string, post: Post) => `${PREFIX}${guildId}:${post}`;

export interface PostFailure {
  post: Post;
  /** Where it was going */
  channelId: string;
  at: number;
  /** Discord's reason, like "Missing Permissions" */
  error: string;
}

/**
 * Sends one of the bot's own posts, with a line in the bot's personality above it if the server has those on (`line`
 * false for the later pages of one post). A refusal a setting can fix is kept until a later one of the same kind goes out
 */
export async function sendPost(post: Post, guildId: string, channel: SendableChannels, message: MessageCreateOptions, line = true) {
  try {
    const withOne = line ? await withLine(post, guildId, channel, message) : { message, line: null };
    const sent = await channel.send(withOne.message);
    db.prepare('DELETE FROM kv WHERE key = ?').run(keyOf(guildId, post));
    // Shown to the next ones, so they say something new. The post went out either way
    const kept = withOne.line;
    if (kept) {
      await import('./features/chat.ts')
        .then(({ keepPostLine }) => keepPostLine(guildId, kept))
        .catch((err: Error) => console.warn(`Couldn’t keep the line above a ${POSTS[post].toLowerCase()} in server ${guildId}: ${err.message}`));
    }
    return sent;
  } catch (err) {
    if (err instanceof DiscordAPIError && FIXABLE.has(Number(err.code))) {
      setKv(keyOf(guildId, post), JSON.stringify({ channelId: channel.id, at: Date.now(), error: err.message }));
    }
    throw err;
  }
}

/** Discord's longest message */
const LONGEST_MESSAGE = 2000;

/** The post with a line above it, and the line, or as it is with no line */
async function withLine(post: Post, guildId: string, channel: SendableChannels, message: MessageCreateOptions): Promise<{ message: MessageCreateOptions; line: string | null }> {
  if (!setting(guildId, 'chatPostLines') || !('guild' in channel) || !channel.guild) return { message, line: null };
  // Chat is loaded only for servers that have these
  const { postLine } = await import('./features/chat.ts');
  // A hop-on ping is posted as people join, so it waits less
  const line = await postLine(channel.guild, POSTS[post], message, post === 'hopOn');
  if (!line || (message.content?.length ?? 0) + line.length + 1 > LONGEST_MESSAGE) return { message, line: null };
  return { message: { ...message, content: message.content ? `${line}\n${message.content}` : line }, line };
}

/** The server's posts that last failed for a reason a setting can fix, newest first */
export function postFailures(guildId: string): PostFailure[] {
  const prefix = `${PREFIX}${guildId}:`;
  const rows = db.prepare("SELECT key, value FROM kv WHERE key >= ? AND key < ? || char(0x10FFFF)").all(prefix, prefix) as { key: string; value: string }[];
  return rows
    .flatMap(({ key, value }) => {
      const post = key.slice(prefix.length) as Post;
      try {
        const failure = JSON.parse(value) as Omit<PostFailure, 'post'>;
        return post in POSTS ? [{ post, ...failure }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.at - a.at);
}
