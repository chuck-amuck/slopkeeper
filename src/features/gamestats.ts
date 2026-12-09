import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  EmbedBuilder,
  Events,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type Client,
  type Guild,
  type GuildMember,
  type User,
} from 'discord.js';
import { db, MIN_PLAY } from '../db.ts';
import { gameKey, gameName, learnFromSteam, noteGame } from '../gameNames.ts';
import { isAllowed, setting } from '../settings.ts';
import { onSteamChange, steamGame } from '../steamStatus.ts';
import type { Feature } from '../types.ts';
import { eachGuild, formatDuration, playingGames, servedGuilds } from '../util.ts';
import { candidatesFor, sharedGames } from './games.ts';
import { spread, stepsOf, type Steps } from './overview.ts';
import { ownedSteamGames } from './steam.ts';
import { every } from '../schedule.ts';

const DAY = 86_400_000;

/** `${guildId}:${userId}` → game → its game_plays row and voice channel, for games being played in voice right now */
const open = new Map<string, Map<string, { id: number; channelId: string }>>();

const insertPlay = db.prepare('INSERT INTO game_plays (guild_id, user_id, game, channel_id, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)');
const extendPlay = db.prepare('UPDATE game_plays SET ended_at = ? WHERE id = ?');
const dropShortPlay = db.prepare('DELETE FROM game_plays WHERE id = ? AND ended_at - started_at < ?');

function close(id: number, now: number) {
  extendPlay.run(now, id);
  dropShortPlay.run(id, MIN_PLAY);
}

/** The voice channel a member's game time counts in, if any */
function countedChannel(member: GuildMember): string | null {
  const { channelId } = member.voice;
  return channelId === member.guild.afkChannelId ? null : channelId;
}

/** Opens and closes plays so they match what the member is playing in voice now */
function sync(member: GuildMember, now: number) {
  if (member.user.bot) return;
  const key = `${member.guild.id}:${member.id}`;
  const channelId = countedChannel(member);
  // By the name each goes by, so two spellings of one game showing at once are one play
  const playing = new Map<string, string>();
  const mine = open.get(key) ?? new Map<string, { id: number; channelId: string }>();
  if (channelId) {
    const shown = playingGames(member);
    // A program's name with Steam saying what's running is that game. Only with one thing showing, to be sure which,
    // and only where Steam status is used. A play already open carries on under the new name
    const steam = shown.length === 1 && setting(member.guild.id, 'steamStatus') ? steamGame(member.id) : undefined;
    const was = steam && gameName(member.guild.id, shown[0]);
    if (steam && was && learnFromSteam(member.guild.id, shown[0], steam.name)) {
      const play = mine.get(was);
      const renamed = gameName(member.guild.id, shown[0]);
      if (play && !mine.has(renamed)) {
        mine.delete(was);
        mine.set(renamed, play);
      }
    }
    for (const raw of shown) {
      noteGame(member.guild.id, raw);
      const name = gameName(member.guild.id, raw);
      if (!playing.has(name)) playing.set(name, raw);
    }
  }
  for (const [game, play] of mine) {
    if (playing.has(game) && play.channelId === channelId) continue;
    close(play.id, now);
    mine.delete(game);
  }
  for (const [game, raw] of playing) {
    if (!mine.has(game)) mine.set(game, { id: Number(insertPlay.run(member.guild.id, member.id, raw, channelId, now, now).lastInsertRowid), channelId: channelId! });
  }
  if (mine.size) open.set(key, mine);
  else open.delete(key);
}

/** Matches open plays to every member's presence, picking up anyone already playing */
function syncAll(client: Client<true>) {
  const now = Date.now();
  for (const guild of servedGuilds(client)) for (const member of guild.members.cache.values()) sync(member, now);
}

/**
 * After a reconnect that couldn't catch up on missed events. Discord only sends who's online, so anyone who
 * went offline meanwhile would stay cached as playing, and their play would grow until they next came online.
 */
export async function resync(client: Client<true>) {
  await eachGuild(client, 'Presence resync', async (guild) => {
    guild.presences.cache.clear();
    await guild.members.fetch({ withPresences: true });
  });
  syncAll(client);
}

/** Brings open plays up to now, so stats include games in progress and a crash loses at most a few minutes */
export function checkpoint() {
  const now = Date.now();
  for (const mine of open.values()) for (const { id } of mine.values()) extendPlay.run(now, id);
}

function playsWhere(user?: string, game?: string): string {
  const where = ['guild_id = :guild', 'channel_id IS NOT NULL', 'ended_at > :since', 'started_at < :until'];
  if (user) where.push('user_id = :user');
  if (game) where.push('game = :game COLLATE NOCASE');
  return where.join(' AND ');
}

interface Span {
  start: number;
  end: number;
}

/** Each game's plays in a period, in time order, with overlaps joined up so people playing together only count once */
export function gameSpans(plays: (Span & { game: string })[]) {
  const games = new Map<string, Span[]>();
  for (const { game, start, end } of plays) {
    const spans = games.get(game) ?? [];
    const last = spans.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else spans.push({ start, end });
    games.set(game, spans);
  }
  return games;
}

/** Selects plays by the name each game goes by, clipped to the period and in time order */
const clippedPlays = (where: string) =>
  `SELECT user_id AS userId, game, MAX(started_at, :since) AS start, MIN(ended_at, :until) AS end, ended_at AS last FROM named_plays WHERE ${where} ORDER BY start`;

export interface Play extends Span {
  userId: string;
  game: string;
  last: number;
}

/** The plays in a period, by one person or of one game if given, each clipped to the period */
export function playsIn(guildId: string, since: number, until: number, user?: string, game?: string): Play[] {
  return db.prepare(clippedPlays(playsWhere(user, game))).all({ guild: guildId, since, until, ...(user ? { user } : {}), ...(game ? { game } : {}) }) as unknown as Play[];
}

/** Totals by game or person. Overlaps count once: a game's time is how long it was being played, not everyone's time added up */
export function stats(
  guildId: string,
  since: number,
  filter: 'user' | 'game' | 'both' | 'none',
  groupBy: 'game' | 'user_id',
  user?: string,
  game?: string,
  until = Date.now(),
) {
  return totalsBy(playsIn(guildId, since, until, filter === 'user' || filter === 'both' ? user : undefined, filter === 'game' || filter === 'both' ? game : undefined), groupBy);
}

/** `stats` for plays already fetched */
export function totalsBy(plays: Play[], groupBy: 'game' | 'user_id') {
  const groups = Map.groupBy(plays, (p) => (groupBy === 'game' ? p.game : p.userId));
  return [...groups]
    .map(([key, group]) => ({
      key,
      ms: [...gameSpans(group).values()].flat().reduce((sum, s) => sum + s.end - s.start, 0),
      n: new Set(group.map((p) => (groupBy === 'game' ? p.userId : p.game))).size,
      last: Math.max(...group.map((p) => p.last)),
    }))
    .sort((a, b) => b.ms - a.ms);
}

/**
 * Game time per hour, day, week or month in the server's time zone, whichever suits the length of the period, counted
 * as in `stats`. Every step is listed, so a quiet one shows up as a gap.
 */
export function activity(guildId: string, since: number, until: number, timeZone: string, user?: string, game?: string) {
  const rows = playsIn(guildId, since, until, user, game);
  const first = since || rows.reduce((earliest, p) => Math.min(earliest, p.start), Infinity);
  return activityIn(rows, rows.length ? stepsOf(first, until, timeZone) : { step: 'day', starts: [], ends: [] });
}

/**
 * Game time in steps already picked: the total in each, each of the `top` games' own, and the rest's together (null
 * when there's none). People playing one game together count once
 */
export function activityIn(rows: Play[], steps: Steps, top: string[] = []) {
  const perGame = new Map([...gameSpans(rows)].map(([name, spans]) => [name, spread(spans, steps)]));
  const total = steps.starts.map((_, i) => [...perGame.values()].reduce((sum, values) => sum + values[i], 0));
  const games = top.map((name) => ({ name, values: perGame.get(name) ?? steps.starts.map(() => 0) }));
  const rest = total.map((ms, i) => Math.max(0, ms - games.reduce((sum, g) => sum + g.values[i], 0)));
  return {
    step: steps.step,
    buckets: steps.starts.map((start, i) => ({ start, ms: total[i] })),
    until: steps.ends.at(-1) ?? null,
    games,
    other: rest.some((ms) => ms > 0) ? rest : null,
  };
}

/** Time two people spent in the same game in the same voice channel, most first */
export function playedTogether(guildId: string, a: string, b: string) {
  return db
    .prepare(
      `SELECT x.game AS game, SUM(MIN(x.ended_at, y.ended_at) - MAX(x.started_at, y.started_at)) AS ms
       FROM named_plays x JOIN named_plays y
         ON y.guild_id = x.guild_id AND y.game = x.game AND y.channel_id = x.channel_id AND y.user_id = ? AND y.started_at < x.ended_at AND y.ended_at > x.started_at
       WHERE x.guild_id = ? AND x.user_id = ?
       GROUP BY x.game ORDER BY ms DESC`,
    )
    .all(b, guildId, a) as { game: string; ms: number }[];
}

/** Voice sessions two people were both part of. Only each person's total is kept, so the shorter one is the most they can have overlapped */
export function voiceTogether(guildId: string, a: string, b: string) {
  return db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(MIN(x.seconds, y.seconds)), 0) AS seconds
       FROM session_members x
       JOIN session_members y ON y.session_id = x.session_id AND y.user_id = ?
       JOIN sessions s ON s.id = x.session_id
       WHERE s.guild_id = ? AND x.user_id = ?`,
    )
    .get(b, guildId, a) as { n: number; seconds: number };
}

/** Everything /compare shows about two people, over all time */
export function comparison(guildId: string, a: string, b: string) {
  checkpoint();
  const total = (id: string) => stats(guildId, 0, 'user', 'game', id).reduce((sum, g) => sum + g.ms, 0);
  return { games: playedTogether(guildId, a, b), voice: voiceTogether(guildId, a, b), shared: sharedGames(guildId, a, b), totals: [total(a), total(b)] };
}

/**
 * Each game's time played in voice over all time, as Stats counts it, and when it last was. Plays are put under their
 * name's key first, so any spelling finds them and people playing at once under different spellings count once
 */
export function playedByKey(guildId: string): Map<string, { ms: number; last: number }> {
  checkpoint();
  const keys = new Map<string, string>();
  const keyOf = (name: string) => keys.get(name) ?? keys.set(name, gameKey(gameName(guildId, name))).get(name)!;
  const plays = playsIn(guildId, 0, Date.now()).map((p) => ({ ...p, game: keyOf(p.game) }));
  return new Map(totalsBy(plays, 'game').map((g) => [g.key, { ms: g.ms, last: g.last }]));
}

/** Everyone Stats has something on: time in voice, or a game played there. Plays are stored from their start */
export function peopleWithStats(guildId: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT m.user_id AS id FROM session_members m JOIN sessions s ON s.id = m.session_id WHERE s.guild_id = ? AND m.seconds > 0
       UNION SELECT user_id FROM game_plays WHERE guild_id = ? AND channel_id IS NOT NULL`,
    )
    .all(guildId, guildId) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/** How many times someone has played a game between two moments */
export function sessionCount(guildId: string, user: string, game: string, since: number, until = Number.MAX_SAFE_INTEGER) {
  return (
    db
      .prepare('SELECT COUNT(*) AS n FROM named_plays WHERE guild_id = ? AND channel_id IS NOT NULL AND user_id = ? AND game = ? COLLATE NOCASE AND ended_at > ? AND started_at < ?')
      .get(guildId, user, game, since, until) as {
      n: number;
    }
  ).n;
}

/** What the people in a group could play, with what each of them has put into it, for comparing the options */
export async function pickFor(guild: Guild, here: string[]) {
  const found = await candidatesFor(guild, here);
  if (!found) return null;
  checkpoint();
  const keyOf = (name: string) => gameKey(gameName(guild.id, name));
  const played = new Map(here.map((id) => [id, new Map(stats(guild.id, 0, 'user', 'game', id).map((g) => [keyOf(g.key), g]))]));
  const steam = new Map(here.map((id) => [id, ownedSteamGames(id)]));

  const rows = found.candidates.map((c) => {
    const players = found.counted.map((id) => {
      const here = played.get(id)!.get(keyOf(c.name));
      const owned = c.appid === null ? undefined : steam.get(id)!.get(c.appid);
      return { id, steamMinutes: owned?.playtime ?? null, recentMinutes: owned?.recent ?? 0, playedMs: here?.ms ?? 0, last: here?.last ?? null };
    });
    const lasts = players.flatMap((p) => p.last ?? []);
    return {
      name: c.name,
      appid: c.appid,
      missing: c.missing,
      borrowed: c.borrowed,
      coop: c.coop,
      pvp: c.pvp,
      deck: c.deck,
      recentMinutes: c.recent,
      steamMinutes: players.reduce((sum, p) => sum + (p.steamMinutes ?? 0), 0),
      playedMs: players.reduce((sum, p) => sum + p.playedMs, 0),
      last: lasts.length ? Math.max(...lasts) : null,
      players,
    };
  });
  return { counted: found.counted, notes: found.notes, ready: rows.filter((r) => !r.missing.length), almost: rows.filter((r) => r.missing.length === 1) };
}

export const PERIODS = {
  week: { label: 'past week', ms: 7 * DAY },
  month: { label: 'past month', ms: 30 * DAY },
  year: { label: 'past year', ms: 365 * DAY },
  all: { label: 'all time', ms: Infinity },
};

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const countPeople = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
/** Keeps the top-10 lists inside Discord's limit on embed fields, whatever a game calls itself */
export const short = (name: string) => (name.length > 60 ? `${name.slice(0, 59)}…` : name);
export const rank = (idx: number) => ['🥇', '🥈', '🥉'][idx] ?? `${idx + 1}.`;
const ago = (ms: number) => `<t:${Math.floor(ms / 1000)}:R>`;

export const gameStats: Feature = {
  title: 'Game stats',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('gamestats')
        .setDescription('What this server plays in voice: overall, per person or per game')
        .addUserOption((o) => o.setName('user').setDescription('Just this person'))
        .addStringOption((o) => o.setName('game').setDescription('Just this game').setMaxLength(100).setAutocomplete(true))
        .addStringOption((o) =>
          o
            .setName('period')
            .setDescription('Time range (default: past month)')
            .addChoices(...Object.entries(PERIODS).map(([value, p]) => ({ name: p.label[0].toUpperCase() + p.label.slice(1), value }))),
        ),
      async autocomplete(i) {
        if (!i.inGuild()) return i.respond([]);
        const query = `%${i.options.getFocused().replace(/[%_]/g, '')}%`;
        const rows = db
          .prepare('SELECT game, SUM(ended_at - started_at) AS ms FROM named_plays WHERE guild_id = ? AND channel_id IS NOT NULL AND game LIKE ? GROUP BY game ORDER BY ms DESC LIMIT 25')
          .all(i.guildId, query) as { game: string }[];
        return i.respond(rows.map((r) => ({ name: r.game.slice(0, 100), value: r.game.slice(0, 100) })));
      },
      async run(i) {
        if (!i.inCachedGuild()) return i.reply({ content: 'Use this in a server.', flags: MessageFlags.Ephemeral });
        checkpoint();
        const period = PERIODS[(i.options.getString('period') ?? 'month') as keyof typeof PERIODS];
        const since = Number.isFinite(period.ms) ? Date.now() - period.ms : 0;
        const user = i.options.getUser('user');
        const name = i.options.getMember('user')?.displayName ?? user?.displayName;
        const game = i.options.getString('game')?.trim();
        const isMember = (id: string) => i.guild.members.cache.has(id);
        const embed = new EmbedBuilder().setColor(0x57f287).setFooter({ text: `${period.label} · games played in voice` });
        const nothing = (what: string) => i.reply({ content: `No ${what} in the ${period.label}.`, flags: MessageFlags.Ephemeral });

        if (user && game) {
          const players = stats(i.guildId, since, 'game', 'user_id', undefined, game).filter((r) => isMember(r.key));
          const idx = players.findIndex((r) => r.key === user.id);
          if (idx < 0) return nothing(`${game} for ${name}`);
          const sessions = sessionCount(i.guildId, user.id, game, since);
          const me = players[idx];
          embed
            .setTitle(`🎮 ${name} · ${game}`)
            .setDescription(
              `**${formatDuration(me.ms)}** over ${plural(sessions, 'session')}, last played ${ago(me.last)}\n` +
                `${rank(idx)} of ${plural(players.length, 'player')} here`,
            );
          return i.reply({ embeds: [embed], allowedMentions: { parse: [] } });
        }

        if (user) {
          const games = gamesOf(i.guildId, user, name!, period);
          return games ? i.reply({ embeds: [games] }) : nothing(`games for ${name}`);
        }

        if (game) {
          const players = stats(i.guildId, since, 'game', 'user_id', undefined, game).filter((r) => isMember(r.key));
          if (!players.length) return nothing(`${game} plays`);
          const total = stats(i.guildId, since, 'game', 'game', undefined, game).reduce((sum, g) => sum + g.ms, 0);
          embed
            .setTitle(`🎮 ${game}`)
            .setDescription(
              `**${formatDuration(total)}** played by ${countPeople(players.length)}\n\n` +
                players
                  .slice(0, 15)
                  .map((p, idx) => `${rank(idx)} <@${p.key}> · ${formatDuration(p.ms)} · ${ago(p.last)}`)
                  .join('\n'),
            );
          return i.reply({ embeds: [embed], allowedMentions: { parse: [] } });
        }

        const games = stats(i.guildId, since, 'none', 'game');
        const people = stats(i.guildId, since, 'none', 'user_id').filter((r) => isMember(r.key));
        if (!games.length) return nothing('games played');
        const total = games.reduce((sum, g) => sum + g.ms, 0);
        embed
          .setTitle('🎮 Game stats')
          .setDescription(`**${formatDuration(total)}** across ${plural(games.length, 'game')} by ${countPeople(people.length)}`)
          .addFields(
            {
              name: 'Most played',
              value: games
                .slice(0, 10)
                .map((g, idx) => `${rank(idx)} **${short(g.key)}** · ${formatDuration(g.ms)} · ${plural(g.n, 'player')}`)
                .join('\n'),
            },
            {
              name: 'Biggest gamers',
              value:
                people
                  .slice(0, 10)
                  .map((p, idx) => `${rank(idx)} <@${p.key}> · ${formatDuration(p.ms)} · ${plural(p.n, 'game')}`)
                  .join('\n') || '—',
            },
          );
        return i.reply({ embeds: [embed], allowedMentions: { parse: [] } });
      },
    },
    {
      data: new SlashCommandBuilder()
        .setName('compare')
        .setDescription('What two people have in common: games they both own and time played together')
        .addUserOption((o) => o.setName('user').setDescription('Who to compare').setRequired(true))
        .addUserOption((o) => o.setName('with').setDescription('Who to compare them with (default: you)')),
      async run(i) {
        if (!i.inCachedGuild()) return i.reply({ content: 'Use this in a server.', flags: MessageFlags.Ephemeral });
        const first = i.options.getUser('with') ?? i.user;
        const second = i.options.getUser('user', true);
        if (first.id === second.id) return i.reply({ content: 'Pick two different people.', flags: MessageFlags.Ephemeral });
        if (first.bot || second.bot) return i.reply({ content: 'Bots don’t play games. Pick two people.', flags: MessageFlags.Ephemeral });

        return i.reply({ embeds: [compared(i.guild, first, second)], allowedMentions: { parse: [] } });
      },
    },
  ],
  menus: [
    {
      data: new ContextMenuCommandBuilder().setName('Game stats').setType(ApplicationCommandType.User).setContexts(InteractionContextType.Guild),
      about: 'On a member: what they’ve played here in the past month, just for you.',
      async run(i) {
        if (!i.isUserContextMenuCommand() || !i.inCachedGuild()) return i.reply({ content: 'Use this in a server.', flags: MessageFlags.Ephemeral });
        checkpoint();
        const name = i.targetMember?.displayName ?? i.targetUser.displayName;
        const games = gamesOf(i.guildId, i.targetUser, name, PERIODS.month);
        return i.reply(games ? { embeds: [games], flags: MessageFlags.Ephemeral } : { content: `No games for ${name} in the past month.`, flags: MessageFlags.Ephemeral });
      },
    },
    {
      data: new ContextMenuCommandBuilder().setName('Compare with me').setType(ApplicationCommandType.User).setContexts(InteractionContextType.Guild),
      about: 'On a member: what you and they have in common, as /compare shows, just for you.',
      async run(i) {
        if (!i.isUserContextMenuCommand() || !i.inCachedGuild()) return i.reply({ content: 'Use this in a server.', flags: MessageFlags.Ephemeral });
        if (i.targetUser.id === i.user.id) return i.reply({ content: 'That’s you. Pick someone else.', flags: MessageFlags.Ephemeral });
        if (i.targetUser.bot) return i.reply({ content: 'Bots don’t play games. Pick a person.', flags: MessageFlags.Ephemeral });
        checkpoint();
        return i.reply({ embeds: [compared(i.guild, i.user, i.targetUser)], flags: MessageFlags.Ephemeral });
      },
    },
  ],
  setup(client) {
    syncAll(client);
    onSteamChange(() => syncAll(client));
    // Only fires for later reconnects: this listener is added after the first one
    client.on(Events.ShardReady, () => void resync(client).catch((err) => console.error('Resyncing play stats after reconnecting failed:', err)));
    client.on(Events.PresenceUpdate, (_old, presence) => {
      if (presence.member && presence.guild && isAllowed(presence.guild.id)) sync(presence.member, Date.now());
    });
    client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      if (oldState.channelId === newState.channelId) return; // mute/deafen/stream toggles
      if (newState.member && isAllowed(newState.guild.id)) sync(newState.member, Date.now());
    });
    client.on(Events.GuildMemberRemove, (member) => {
      const mine = open.get(`${member.guild.id}:${member.id}`);
      if (!mine) return;
      for (const { id } of mine.values()) close(id, Date.now());
      open.delete(`${member.guild.id}:${member.id}`);
    });
    every('Saving plays', 5 * 60_000, checkpoint);
  },
  shutdown() {
    const now = Date.now();
    for (const mine of open.values()) for (const { id } of mine.values()) close(id, now);
    open.clear();
  },
};

/** One person's games in a period, most played first, for /gamestats and the Game stats app. Null if they played none */
function gamesOf(guildId: string, user: User, name: string, period: (typeof PERIODS)[keyof typeof PERIODS]) {
  const since = Number.isFinite(period.ms) ? Date.now() - period.ms : 0;
  const games = stats(guildId, since, 'user', 'game', user.id);
  if (!games.length) return null;
  const total = games.reduce((sum, g) => sum + g.ms, 0);
  return new EmbedBuilder()
    .setColor(0x57f287)
    .setFooter({ text: `${period.label} · games played in voice` })
    .setTitle(`🎮 ${name}’s games`)
    .setThumbnail(user.displayAvatarURL())
    .setDescription(
      `**${formatDuration(total)}** across ${plural(games.length, 'game')}\n\n` +
        games
          .slice(0, 15)
          .map((g, idx) => `${rank(idx)} **${short(g.key)}** · ${formatDuration(g.ms)} · ${ago(g.last)}`)
          .join('\n'),
    );
}

/** What two people have in common, for /compare and the Compare with me app */
function compared(guild: Guild, first: User, second: User) {
  const nameOf = (u: typeof first) => guild.members.cache.get(u.id)?.displayName ?? u.displayName;
  const { games, voice, shared, totals } = comparison(guild.id, first.id, second.id);

  const summary: string[] = [];
  if (games.length) summary.push(`**${formatDuration(games.reduce((sum, g) => sum + g.ms, 0))}** in the same game and voice channel`);
  if (voice.n) summary.push(`**${plural(voice.n, 'voice session')}** together, up to ${formatDuration(voice.seconds * 1000)}`);
  if (!summary.length) summary.push('No time together on record yet.');
  summary.push(`All-time game time: ${nameOf(first)} ${formatDuration(totals[0])}, ${nameOf(second)} ${formatDuration(totals[1])}`);

  const embed = new EmbedBuilder().setColor(0x57f287).setTitle(`🤝 ${nameOf(first)} and ${nameOf(second)}`).setDescription(summary.join('\n'));
  if (games.length) {
    embed.addFields({
      name: 'Played together most',
      value: games
        .slice(0, 5)
        .map((g, idx) => `${rank(idx)} **${short(g.game)}** · ${formatDuration(g.ms)}`)
        .join('\n'),
    });
  }
  embed.addFields({
    name: `Both own (${shared.length})`,
    value: shared.map((g) => short(g.name)).slice(0, 15).join(', ') || 'Nothing yet. Link Steam with `/steam link` or mark games with `/game own`.',
  });
  return embed;
}
