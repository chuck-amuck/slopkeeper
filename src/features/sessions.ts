import { EmbedBuilder, Events, MessageFlags, SlashCommandBuilder, type Client, type GuildMember, type VoiceBasedChannel } from 'discord.js';
import { db, getKv, setKv, transaction } from '../db.ts';
import { gameName, isNotAGame } from '../gameNames.ts';
import { isAllowed, setting } from '../settings.ts';
import { due, every, once, WEEKLY, type Repeating } from '../schedule.ts';
import { onSteamChange } from '../steamStatus.ts';
import type { Feature } from '../types.ts';
import { announceChannel, eachGuild, formatDuration, humansIn, playingGames, servedGuilds, zonedDate } from '../util.ts';
import { checkpoint, short, stats } from './gamestats.ts';
import { sendPost } from '../postFailures.ts';

interface LiveSession {
  guildId: string;
  startedAt: number;
  /** userId -> time they joined (only people currently in the channel) */
  present: Map<string, number>;
  /** userId -> ms accumulated from completed stints */
  totals: Map<string, number>;
  games: Set<string>;
  emptySince?: number;
  endTimer?: NodeJS.Timeout;
}

const live = new Map<string, LiveSession>();

/** `${channelId}:${userId}` → the voice_stints row of someone in a counted channel now, and its server */
const stints = new Map<string, { id: number; guildId: string }>();
const openStint = db.prepare('INSERT INTO voice_stints (guild_id, user_id, channel_id, joined_at, left_at) VALUES (?, ?, ?, ?, ?)');
const moveStint = db.prepare('UPDATE voice_stints SET left_at = ? WHERE id = ?');

function stintStarts(guildId: string, channelId: string, userId: string, now: number) {
  const key = `${channelId}:${userId}`;
  if (!stints.has(key)) stints.set(key, { id: Number(openStint.run(guildId, userId, channelId, now, now).lastInsertRowid), guildId });
}

function stintEnds(channelId: string, userId: string, now: number) {
  const key = `${channelId}:${userId}`;
  const stint = stints.get(key);
  if (!stint) return;
  moveStint.run(now, stint.id);
  stints.delete(key);
}

/** Ends everyone's stint in a server, as when the bot is removed from it and won't hear them leave */
export function endGuildStints(guildId: string, now = Date.now()) {
  for (const [key, stint] of stints) {
    if (stint.guildId !== guildId) continue;
    moveStint.run(now, stint.id);
    stints.delete(key);
  }
}

/** Brings everyone's time in voice up to now, so stats include it and a crash loses little */
export function checkpointVoice(now = Date.now()) {
  for (const { id } of stints.values()) moveStint.run(now, id);
}

/** Ends every stint, as when the bot stops: a restart starts them again for whoever's still there */
function endStints(now: number) {
  checkpointVoice(now);
  stints.clear();
}
const DAY = 86_400_000;
/** Where sessions are kept over a restart */
const SAVED_KEY = 'voiceSessions';
/** A session carries on after a restart this soon, so a redeploy doesn't split a night in two or lose its recap */
const RESUME_WITHIN_MS = 10 * 60_000;
/** Set once the sessions are kept for the restart, so shutting down doesn't also record them as over */
let savedForRestart = false;
const timers: Repeating[] = [];

interface SavedSession {
  channelId: string;
  guildId: string;
  startedAt: number;
  present: [string, number][];
  totals: [string, number][];
  games: string[];
  emptySince?: number;
}

/** Counts each person still in a session up to `at`, as if they'd all left then */
function closeAt(s: LiveSession, at: number) {
  for (const [userId, joinedAt] of s.present) s.totals.set(userId, (s.totals.get(userId) ?? 0) + at - joinedAt);
  s.present.clear();
}

/**
 * Picks up the sessions the bot was keeping before it restarted. One whose channel still has people in carries on,
 * counting their time in between; an empty one gets what's left of its grace period. After a long gap they're
 * recorded as they were when the bot stopped
 */
export function carryOn(client: Client<true>, now: number) {
  const raw = getKv(SAVED_KEY);
  if (!raw) return;
  setKv(SAVED_KEY, '');
  let saved: { at: number; sessions: SavedSession[] };
  try {
    saved = JSON.parse(raw);
  } catch {
    return;
  }
  for (const entry of saved.sessions ?? []) {
    const s: LiveSession = { guildId: entry.guildId, startedAt: entry.startedAt, present: new Map(entry.present), totals: new Map(entry.totals), games: new Set(entry.games), emptySince: entry.emptySince };
    const channel = client.guilds.cache.get(entry.guildId)?.channels.cache.get(entry.channelId);
    if (now - saved.at > RESUME_WITHIN_MS || !channel?.isVoiceBased() || !isAllowed(entry.guildId) || live.has(entry.channelId)) {
      closeAt(s, saved.at);
      save(s, entry.channelId, s.emptySince ?? saved.at);
      continue;
    }
    // Whoever left while the bot was away counts until it went
    const here = new Set(humansIn(channel).map((m) => m.id));
    for (const [userId, joinedAt] of [...s.present]) {
      if (here.has(userId)) continue;
      s.present.delete(userId);
      s.totals.set(userId, (s.totals.get(userId) ?? 0) + saved.at - joinedAt);
    }
    live.set(entry.channelId, s);
    for (const member of humansIn(channel)) join(channel, member, now);
    if (s.present.size) continue;
    s.emptySince ??= saved.at;
    const left = setting(s.guildId, 'sessionGraceMin') * 60_000 - (now - s.emptySince);
    s.endTimer = setTimeout(() => void finish(client, entry.channelId).catch((err) => console.error('Ending a voice session failed:', err)), Math.max(0, left));
  }
}

export function join(channel: VoiceBasedChannel, member: GuildMember, now: number) {
  if (channel.id === channel.guild.afkChannelId) return;
  let s = live.get(channel.id);
  if (!s) {
    s = { guildId: channel.guild.id, startedAt: now, present: new Map(), totals: new Map(), games: new Set() };
    live.set(channel.id, s);
  }
  if (s.endTimer) {
    clearTimeout(s.endTimer);
    s.endTimer = undefined;
    s.emptySince = undefined;
  }
  if (!s.present.has(member.id)) s.present.set(member.id, now);
  stintStarts(channel.guild.id, channel.id, member.id, now);
  for (const game of playingGames(member)) s.games.add(game);
}

export function leave(client: Client<true>, channelId: string, userId: string, now: number) {
  stintEnds(channelId, userId, now);
  const s = live.get(channelId);
  const joinedAt = s?.present.get(userId);
  if (!s || joinedAt === undefined) return;
  s.present.delete(userId);
  s.totals.set(userId, (s.totals.get(userId) ?? 0) + now - joinedAt);
  if (s.present.size === 0) {
    // Grace period so a quick disconnect/reconnect doesn't split the night into two sessions
    s.emptySince = now;
    s.endTimer = setTimeout(() => void finish(client, channelId).catch((err) => console.error('Ending a voice session failed:', err)), setting(s.guildId, 'sessionGraceMin') * 60_000);
  }
}

async function finish(client: Client<true>, channelId: string) {
  const s = live.get(channelId);
  if (!s || s.present.size > 0) return;
  live.delete(channelId);

  const endedAt = s.emptySince ?? Date.now();
  // Time alone counts towards the stats, but it's nothing to announce, and a server can turn recaps off
  if (!save(s, channelId, endedAt) || s.totals.size < 2 || !setting(s.guildId, 'sessionRecap')) return;
  const duration = endedAt - s.startedAt;

  const ranked = [...s.totals].sort((a, b) => b[1] - a[1]);
  const embed = new EmbedBuilder()
    .setTitle(`📼 Session recap · ${formatDuration(duration)}`)
    .setDescription(ranked.map(([userId, ms]) => `<@${userId}> · ${formatDuration(ms)}`).join('\n'))
    .setColor(0x5865f2)
    .setTimestamp(endedAt);
  // Without what someone marked as not a game
  const played = [...new Set([...s.games].filter((game) => !isNotAGame(s.guildId, game)).map((game) => gameName(s.guildId, game)))];
  if (played.length) embed.addFields({ name: 'Played', value: played.join(', ') });

  const out = await announceChannel(client, s.guildId);
  if (out) await sendPost('sessionRecap', s.guildId, out, { embeds: [embed] });
}

/** Records a session if it was long enough to count. Returns whether it was */
function save(s: LiveSession, channelId: string, endedAt: number): boolean {
  if (endedAt - s.startedAt < setting(s.guildId, 'recapMinMinutes') * 60_000) return false;

  transaction(() => {
    const { lastInsertRowid: id } = db
      .prepare('INSERT INTO sessions (guild_id, channel_id, started_at, ended_at) VALUES (?, ?, ?, ?)')
      .run(s.guildId, channelId, s.startedAt, endedAt);
    const addMember = db.prepare('INSERT INTO session_members (session_id, user_id, seconds) VALUES (?, ?, ?)');
    for (const [userId, ms] of s.totals) addMember.run(id, userId, Math.round(ms / 1000));
    const addGame = db.prepare('INSERT INTO session_games (session_id, game) VALUES (?, ?)');
    for (const game of s.games) addGame.run(id, game);
  });
  return true;
}

/** Starts sessions for anyone in voice that isn't tracked yet */
function pickUp(client: Client<true>, now: number) {
  for (const guild of servedGuilds(client)) {
    for (const channel of guild.channels.cache.values()) {
      if (channel.isVoiceBased()) for (const member of humansIn(channel)) join(channel, member, now);
    }
  }
}

/** Adds what people in tracked sessions are playing, for Steam games that come with no Discord event */
export function noteGames(client: Client<true>) {
  for (const [channelId, s] of live) {
    const channel = client.channels.cache.get(channelId);
    if (channel?.isVoiceBased()) for (const member of humansIn(channel)) for (const game of playingGames(member)) s.games.add(game);
  }
}

/** After a reconnect that couldn't catch up on missed events: without this, someone who left meanwhile keeps their session open */
export function resync(client: Client<true>) {
  const now = Date.now();
  for (const [channelId, s] of live) {
    const channel = client.channels.cache.get(channelId);
    const here = new Set(channel?.isVoiceBased() ? humansIn(channel).map((m) => m.id) : []);
    for (const userId of [...s.present.keys()]) if (!here.has(userId)) leave(client, channelId, userId, now);
  }
  pickUp(client, now);
}

/** Everyone's voice time in sessions that started between two moments, most first */
export function voiceTotals(guildId: string, sinceMs: number, untilMs = Number.MAX_SAFE_INTEGER) {
  const rows = db
    .prepare(
      `SELECT sm.user_id AS userId, sm.seconds AS secs, s.started_at AS startedAt
       FROM session_members sm JOIN sessions s ON s.id = sm.session_id
       WHERE s.guild_id = ? AND s.started_at >= ? AND s.started_at < ?`,
    )
    .all(guildId, sinceMs, untilMs) as { userId: string; secs: number; startedAt: number }[];
  // Nights are counted by the server's own calendar, so this happens here instead of in SQL
  const timeZone = setting(guildId, 'timezone');
  const byUser = new Map<string, { userId: string; secs: number; dates: Set<string> }>();
  for (const r of rows) {
    const entry = byUser.get(r.userId) ?? { userId: r.userId, secs: 0, dates: new Set<string>() };
    entry.secs += r.secs;
    entry.dates.add(zonedDate(r.startedAt, timeZone));
    byUser.set(r.userId, entry);
  }
  return [...byUser.values()].sort((a, b) => b.secs - a.secs).map((p) => ({ userId: p.userId, secs: p.secs, nights: p.dates.size }));
}

function leaderboard(guildId: string, sinceMs: number, title: string, untilMs = Date.now()): EmbedBuilder | null {
  const people = voiceTotals(guildId, sinceMs, untilMs).slice(0, 10);
  if (!people.length) return null;

  checkpoint();
  const games = stats(guildId, sinceMs, 'none', 'game', undefined, undefined, untilMs).slice(0, 5);

  const medals = ['🥇', '🥈', '🥉'];
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(
      people
        .map((p, idx) => `${medals[idx] ?? `${idx + 1}.`} <@${p.userId}> · ${formatDuration(p.secs * 1000)} · ${p.nights} night${p.nights === 1 ? '' : 's'}`)
        .join('\n'),
    )
    .setColor(0xfee75c);
  if (games.length) {
    embed.addFields({ name: 'Most played', value: games.map((g) => `${short(g.key)} · ${formatDuration(g.ms)}`).join('\n') });
  }
  return embed;
}

export async function maybePostWeekly(client: Client<true>) {
  await eachGuild(client, 'Weekly leaderboard', async (guild) => {
    if (!setting(guild.id, 'weeklyLeaderboard')) return;
    // Each server's own day, hour and time zone. One that's late, as the bot was down, still covers the week to then
    const when = due(guild.id, 'week', setting(guild.id, 'weeklyPostHour'), { weekday: setting(guild.id, 'weeklyPostDay') });
    await once(`weekly_post:${guild.id}`, when, async (at) => {
      const out = await announceChannel(client, guild.id);
      if (!out) return false;
      const embed = leaderboard(guild.id, at - 7 * DAY, '🏆 This week in voice', at);
      if (embed) await sendPost('weekly', guild.id, out, { embeds: [embed] });
    }, WEEKLY);
  });
}

export const sessions: Feature = {
  title: 'Voice sessions',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('stats')
        .setDescription('Voice leaderboard')
        .addStringOption((o) =>
          o
            .setName('period')
            .setDescription('Time range (default: week)')
            .addChoices({ name: 'Past week', value: 'week' }, { name: 'Past month', value: 'month' }, { name: 'All time', value: 'all' }),
        ),
      async run(i) {
        if (!i.inGuild()) return i.reply({ content: 'Use this in a server.', flags: MessageFlags.Ephemeral });
        const period = i.options.getString('period') ?? 'week';
        const since = period === 'week' ? Date.now() - 7 * DAY : period === 'month' ? Date.now() - 30 * DAY : 0;
        const label = period === 'week' ? 'past week' : period === 'month' ? 'past month' : 'all time';
        const embed = leaderboard(i.guildId, since, `🏆 Voice leaderboard · ${label}`);
        return i.reply(embed ? { embeds: [embed] } : { content: `No recorded sessions in the ${label} yet.` });
      },
    },
  ],
  setup(client) {
    savedForRestart = false;
    // Carry on from before a restart, then pick up anyone else already in voice
    carryOn(client, Date.now());
    pickUp(client, Date.now());
    onSteamChange(() => noteGames(client));
    // Only fires for later reconnects: this listener is added after the first one
    client.on(Events.ShardReady, () => resync(client));

    client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      const member = newState.member;
      if (!member || member.user.bot || !isAllowed(newState.guild.id)) return;
      if (oldState.channelId === newState.channelId) return; // mute/deafen/stream toggles
      const now = Date.now();
      if (oldState.channelId) leave(client, oldState.channelId, member.id, now);
      if (newState.channel) join(newState.channel, member, now);
    });

    client.on(Events.GuildDelete, (guild) => endGuildStints(guild.id));

    client.on(Events.PresenceUpdate, (_old, presence) => {
      const member = presence.member;
      const s = member?.voice.channelId ? live.get(member.voice.channelId) : undefined;
      if (member && s) for (const game of playingGames(member)) s.games.add(game);
    });

    every('Weekly leaderboard', 10 * 60_000, () => maybePostWeekly(client));
    timers.push(every('Saving time in voice', 60_000, checkpointVoice));
  },
  saveForRestart() {
    const kept: SavedSession[] = [...live].map(([channelId, s]) => ({
      channelId,
      guildId: s.guildId,
      startedAt: s.startedAt,
      present: [...s.present],
      totals: [...s.totals],
      games: [...s.games],
      emptySince: s.emptySince,
    }));
    setKv(SAVED_KEY, JSON.stringify({ at: Date.now(), sessions: kept }));
    endStints(Date.now());
    savedForRestart = true;
  },
  shutdown() {
    const now = Date.now();
    for (const timer of timers.splice(0)) timer.stop();
    endStints(now);
    for (const [channelId, s] of live) {
      clearTimeout(s.endTimer);
      // Without a restart to carry on in, there's no time left to post a recap, but the stats shouldn't go down with the bot
      if (savedForRestart) continue;
      closeAt(s, now);
      save(s, channelId, s.emptySince ?? now);
    }
    live.clear();
    savedForRestart = false;
  },
};
