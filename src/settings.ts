import { type FeedName, feeds } from './changes.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { HEARD } from './talkLevel.ts';

const num = (name: string, fallback: number) => (process.env[name] ? Number(process.env[name]) : fallback);

/**
 * Per-server settings: whatever /setup set, otherwise these defaults. The host can change a default for every
 * server with the env var named here; the channel and role have no env default since they only exist in one server.
 */
export const DEFAULTS = {
  announceChannel: null as string | null,
  hopOnRole: null as string | null,
  // TZ also sets the container's clock, so the host's time zone is the natural default
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  weeklyPostDay: num('WEEKLY_POST_DAY', 0), // Sunday
  weeklyPostHour: num('WEEKLY_POST_HOUR', 20),
  weeklyLeaderboard: process.env.WEEKLY_LEADERBOARD !== 'false',
  hopOnMinPeople: num('HOPON_MIN_PEOPLE', 2),
  hopOnCooldownMin: num('HOPON_COOLDOWN_MIN', 120),
  // Off still records sessions for stats, it just doesn't post them
  sessionRecap: process.env.SESSION_RECAP !== 'false',
  recapMinMinutes: num('RECAP_MIN_MINUTES', 15),
  sessionGraceMin: num('SESSION_GRACE_MIN', 5),
  steamCountry: process.env.STEAM_CC || 'us',
  // Off until a server turns it on, since not every server wants a post every few days
  freeGames: process.env.FREE_GAMES === 'true',
  // Unset posts free games in the announce channel
  freeGamesChannel: null as string | null,
  // Most giveaways are filler, so an alert only goes out for one that looks worth having
  freeGamesMinRating: num('FREE_GAMES_MIN_RATING', 70),
  freeGamesTaste: process.env.FREE_GAMES_TASTE !== 'false',
  freeGamesMultiplayer: process.env.FREE_GAMES_MULTIPLAYER === 'true',
  freeGamesUnlisted: process.env.FREE_GAMES_UNLISTED === 'true',
  // Steam is always running a small sale on something, so an alert waits for one worth mentioning
  saleMinDiscount: num('SALE_MIN_DISCOUNT', 25),
  // Sales and bundles are each posted once a day, at this hour in the server's time zone
  salePostHour: num('SALE_POST_HOUR', 18),
  saleSteamWishlists: process.env.SALE_STEAM_WISHLISTS !== 'false',
  // Only does anything with an ITAD_API_KEY, or a GGDEALS_API_KEY for key resellers
  saleOtherStores: process.env.SALE_OTHER_STORES !== 'false',
  // For a server that only buys games to play together
  saleMultiplayer: process.env.SALE_MULTIPLAYER === 'true',
  // Both need an ITAD_API_KEY
  bundleAlerts: process.env.BUNDLE_ALERTS !== 'false',
  bundlesLikeWePlay: process.env.BUNDLES_LIKE_WE_PLAY !== 'false',
  steamStatus: process.env.STEAM_STATUS !== 'false',
  patchNotes: process.env.PATCH_NOTES || 'off',
  patchNotesChannel: null as string | null,
  // Unset posts sales in the announce channel
  saleChannel: null as string | null,
  gameNightReminderMin: num('GAMENIGHT_REMINDER_MIN', 15),
  monthlyRecap: process.env.MONTHLY_RECAP !== 'false',
  evenVolume: process.env.EVEN_VOLUME !== 'false',
  // Nothing plays until someone picks a sound for themselves, so this can default to on
  joinSounds: process.env.JOIN_SOUNDS !== 'false',
  joinSoundCooldownMin: num('JOIN_SOUND_COOLDOWN_MIN', 10),
  joinSoundDelayMs: num('JOIN_SOUND_DELAY_MS', 500),
  // Where servers set it given the choice: 51-65%
  soundVolume: num('SOUND_VOLUME', 60),
  // Each volume's switch to let it go past 200%, by LOUDER_BY. Off until someone turns it on
  soundLouder: process.env.SOUND_LOUDER === 'true',
  // Unset plays nothing
  loopRoom: null as string | null,
  loopSound: null as string | null,
  loopVolume: num('LOOP_VOLUME', 50),
  loopLouder: process.env.LOOP_LOUDER === 'true',
  // Seconds between fresh copies of the looping sound, which layer on top of each other. 0 loops it without a gap instead
  loopEvery: num('LOOP_EVERY', 0),
  // Said over and over in the room as well as the sound, in its own voice. Unset says nothing
  loopText: null as string | null,
  // Unset uses the server's default voice
  loopVoice: null as string | null,
  // Unset uses the server's default effect, and 'none' none
  loopEffect: null as string | null,
  // Seconds between fresh copies of the speech, layered like the sound's. 0 says it again straight away
  loopTextEvery: num('LOOP_TEXT_EVERY', 0),
  // The speech's own volume, apart from the sound's loopVolume
  loopTextVolume: num('LOOP_TEXT_VOLUME', 50),
  loopTextLouder: process.env.LOOP_TEXT_LOUDER === 'true',
  // Played once before the loop starts, and again, restarting the loop, whenever someone else comes in. Unset goes straight to the loop
  loopIntro: null as string | null,
  // How long after someone comes in the intro plays
  loopIntroDelayMs: num('LOOP_INTRO_DELAY_MS', 250),
  // How long the sound and the speech each wait after the intro, or after the loop starts without one
  loopSoundDelayMs: num('LOOP_SOUND_DELAY_MS', 0),
  loopTextDelayMs: num('LOOP_TEXT_DELAY_MS', 0),
  // Unset lets everyone change sounds
  soundManagerRole: null as string | null,
  tts: process.env.TTS !== 'false',
  // Unset lets everyone use it
  ttsRole: null as string | null,
  // A whole paragraph, about 5 minutes of speech
  ttsMaxChars: num('TTS_MAX_CHARS', 4000),
  ttsCooldownSec: num('TTS_COOLDOWN_SEC', 5),
  ttsVoice: process.env.TTS_VOICE || 'southern-man',
  // An effect lines are said through when nobody picks one, or 'none'
  ttsEffect: process.env.TTS_EFFECT || 'none',
  // The voices run a little fast at their natural speed
  ttsSpeed: num('TTS_SPEED', 85),
  ttsPauseMs: num('TTS_PAUSE_MS', 200),
  // 100 is a little louder than a sound with Even volume on, to be heard over people talking
  ttsVolume: num('TTS_VOLUME', 100),
  ttsLouder: process.env.TTS_LOUDER === 'true',
  // Unset reads nothing out
  ttsChannel: null as string | null,
  ttsChannelWho: process.env.TTS_CHANNEL_WHO || 'everyone',
  ttsGreet: process.env.TTS_GREET === 'true',
  ttsGreeting: process.env.TTS_GREETING || '{name} joined',
  ttsNightReminders: process.env.TTS_NIGHT_REMINDERS === 'true',
  ttsHopOn: process.env.TTS_HOP_ON === 'true',
  // Songs are levelled to a loud master's level, and music's 100% is a fifth of a sound's, so at 100% they sit well under
  // the bot's speech, as background music should: about 17 dB under it at 100%
  musicVolume: num('MUSIC_VOLUME', 100),
  musicLouder: process.env.MUSIC_LOUDER === 'true',
  // Songs levelled so each plays about as loud as the others
  evenMusic: process.env.EVEN_MUSIC !== 'false',
  // Music drops while people talk in the call, as it does under the bot's speech. The bot then isn't deafened, to notice
  musicDucksForPeople: process.env.MUSIC_DUCKS_FOR_PEOPLE !== 'false',
  // What counts as people talking: any sound, talking (not background noise) or only loud talking. src/talkLevel.ts
  musicDucksFor: Object.hasOwn(HEARD, process.env.MUSIC_DUCKS_FOR ?? '') ? process.env.MUSIC_DUCKS_FOR! : 'talking',
  // How far, in percent: 70 leaves it at 30%, as under the bot's speech, and 100 silences it
  musicDuckBy: num('MUSIC_DUCK_BY', 70),
  // Off until someone turns it on, so the music stops when the queue runs out, as people expect
  musicAutoplay: process.env.MUSIC_AUTOPLAY === 'true',
  // Unset lets everyone control music
  musicDjRole: null as string | null,
  // Where songs are looked for by name: spotify or youtube-music. The other is asked when it fails or finds nothing
  musicSearch: process.env.MUSIC_SEARCH === 'youtube-music' ? 'youtube-music' : 'spotify',
  musicSearchFallback: process.env.MUSIC_SEARCH_FALLBACK !== 'false',
  // Only does anything with an ANTHROPIC_API_KEY
  chat: process.env.CHAT !== 'false',
  // Who the bot is: a profile from src/features/chatProfiles.ts, which every server shares. The built-in one is the Robot butler
  chatProfile: 'butler',
  chatModel: process.env.CHAT_MODEL || 'haiku',
  // A cent or so a search, only when someone asks for a strategy, a build or news
  chatWebSearch: process.env.CHAT_WEB_SEARCH !== 'false',
  // Game nights and votes, with the same permissions as the commands
  chatActions: process.env.CHAT_ACTIONS !== 'false',
  // Insults someone who's rude to it, from their games
  chatRoasts: process.env.CHAT_ROASTS !== 'false',
  // A line in its personality above the bot's automatic posts, written by the chat model
  chatPostLines: process.env.CHAT_POST_LINES !== 'false',
  // Off until a server turns it on, as not everyone wants every answer read out
  chatVoice: process.env.CHAT_VOICE || 'off',
  // Each answer costs a little, so a busy day stops here
  chatDailyLimit: num('CHAT_DAILY_LIMIT', 200),
};

if (process.env.MUSIC_SEARCH && !['spotify', 'youtube-music'].includes(process.env.MUSIC_SEARCH)) {
  console.warn(`MUSIC_SEARCH is “${process.env.MUSIC_SEARCH}”, which isn’t spotify or youtube-music, so searches start on Spotify`);
}

/** Env var that sets each setting's default, for /setup show */
export const DEFAULT_ENV: Partial<Record<SettingKey, string>> = {
  timezone: 'TZ',
  weeklyPostDay: 'WEEKLY_POST_DAY',
  weeklyPostHour: 'WEEKLY_POST_HOUR',
  weeklyLeaderboard: 'WEEKLY_LEADERBOARD',
  hopOnMinPeople: 'HOPON_MIN_PEOPLE',
  hopOnCooldownMin: 'HOPON_COOLDOWN_MIN',
  sessionRecap: 'SESSION_RECAP',
  recapMinMinutes: 'RECAP_MIN_MINUTES',
  sessionGraceMin: 'SESSION_GRACE_MIN',
  steamCountry: 'STEAM_CC',
  freeGames: 'FREE_GAMES',
  freeGamesMinRating: 'FREE_GAMES_MIN_RATING',
  freeGamesTaste: 'FREE_GAMES_TASTE',
  freeGamesMultiplayer: 'FREE_GAMES_MULTIPLAYER',
  freeGamesUnlisted: 'FREE_GAMES_UNLISTED',
  saleMinDiscount: 'SALE_MIN_DISCOUNT',
  salePostHour: 'SALE_POST_HOUR',
  saleSteamWishlists: 'SALE_STEAM_WISHLISTS',
  saleOtherStores: 'SALE_OTHER_STORES',
  saleMultiplayer: 'SALE_MULTIPLAYER',
  bundleAlerts: 'BUNDLE_ALERTS',
  bundlesLikeWePlay: 'BUNDLES_LIKE_WE_PLAY',
  steamStatus: 'STEAM_STATUS',
  patchNotes: 'PATCH_NOTES',
  gameNightReminderMin: 'GAMENIGHT_REMINDER_MIN',
  monthlyRecap: 'MONTHLY_RECAP',
  evenVolume: 'EVEN_VOLUME',
  joinSounds: 'JOIN_SOUNDS',
  joinSoundCooldownMin: 'JOIN_SOUND_COOLDOWN_MIN',
  joinSoundDelayMs: 'JOIN_SOUND_DELAY_MS',
  soundVolume: 'SOUND_VOLUME',
  soundLouder: 'SOUND_LOUDER',
  loopVolume: 'LOOP_VOLUME',
  loopLouder: 'LOOP_LOUDER',
  loopEvery: 'LOOP_EVERY',
  loopTextEvery: 'LOOP_TEXT_EVERY',
  loopIntroDelayMs: 'LOOP_INTRO_DELAY_MS',
  loopTextVolume: 'LOOP_TEXT_VOLUME',
  loopTextLouder: 'LOOP_TEXT_LOUDER',
  loopSoundDelayMs: 'LOOP_SOUND_DELAY_MS',
  loopTextDelayMs: 'LOOP_TEXT_DELAY_MS',
  tts: 'TTS',
  ttsMaxChars: 'TTS_MAX_CHARS',
  ttsCooldownSec: 'TTS_COOLDOWN_SEC',
  ttsVoice: 'TTS_VOICE',
  ttsEffect: 'TTS_EFFECT',
  ttsSpeed: 'TTS_SPEED',
  ttsPauseMs: 'TTS_PAUSE_MS',
  ttsVolume: 'TTS_VOLUME',
  ttsLouder: 'TTS_LOUDER',
  ttsChannelWho: 'TTS_CHANNEL_WHO',
  ttsGreet: 'TTS_GREET',
  ttsGreeting: 'TTS_GREETING',
  ttsNightReminders: 'TTS_NIGHT_REMINDERS',
  ttsHopOn: 'TTS_HOP_ON',
  musicVolume: 'MUSIC_VOLUME',
  musicLouder: 'MUSIC_LOUDER',
  evenMusic: 'EVEN_MUSIC',
  musicDucksForPeople: 'MUSIC_DUCKS_FOR_PEOPLE',
  musicDucksFor: 'MUSIC_DUCKS_FOR',
  musicDuckBy: 'MUSIC_DUCK_BY',
  musicAutoplay: 'MUSIC_AUTOPLAY',
  musicSearch: 'MUSIC_SEARCH',
  musicSearchFallback: 'MUSIC_SEARCH_FALLBACK',
  chat: 'CHAT',
  chatModel: 'CHAT_MODEL',
  chatWebSearch: 'CHAT_WEB_SEARCH',
  chatActions: 'CHAT_ACTIONS',
  chatRoasts: 'CHAT_ROASTS',
  chatPostLines: 'CHAT_POST_LINES',
  chatVoice: 'CHAT_VOICE',
  chatDailyLimit: 'CHAT_DAILY_LIMIT',
};

export type SettingKey = keyof typeof DEFAULTS;
type SettingValue<K extends SettingKey> = (typeof DEFAULTS)[K];

// Prepared once: settings are read on nearly every event
const readSetting = db.prepare('SELECT value FROM guild_settings WHERE guild_id = ? AND key = ?');

/** The raw /setup value, or undefined when the server uses the default */
export function storedSetting(guildId: string, key: SettingKey): string | undefined {
  const row = readSetting.get(guildId, key) as { value: string } | undefined;
  return row?.value;
}

export function setting<K extends SettingKey>(guildId: string, key: K): SettingValue<K> {
  const raw = storedSetting(guildId, key);
  const fallback = DEFAULTS[key];
  if (raw === undefined) return fallback;
  if (typeof fallback === 'number') return Number(raw) as SettingValue<K>;
  if (typeof fallback === 'boolean') return (raw === 'true') as SettingValue<K>;
  return raw as SettingValue<K>;
}

/** Settings that pages besides Settings show, and the live updates those pages follow, so a change shows on them at once */
const SHOWN_ON: Partial<Record<SettingKey, FeedName[]>> = {
  // The volume sliders on the Soundboard and behind the Volume button on every page
  soundVolume: ['volumes'],
  ttsVolume: ['volumes'],
  loopVolume: ['volumes'],
  loopTextVolume: ['volumes'],
  // Whether there's speech or a looping room to have a volume for, and whether the Say boxes show
  tts: ['volumes', 'speech'],
  loopRoom: ['volumes'],
  loopSound: ['volumes'],
  loopText: ['volumes'],
  // The music card has it too. Autoplay's switch is told through the card, which changes with it
  musicVolume: ['music', 'volumes'],
  // How far each volume's sliders go
  soundLouder: ['volumes'],
  ttsLouder: ['volumes'],
  musicLouder: ['volumes'],
  loopLouder: ['volumes'],
  loopTextLouder: ['volumes'],
  // Manage's switch
  evenVolume: ['sounds'],
  // Night times, and the channel the planning form starts on
  timezone: ['nights'],
  announceChannel: ['nights'],
  // The header's profile picker
  chatProfile: ['profile'],
  // What the Say boxes start on, and how long a line they take
  ttsVoice: ['speech'],
  ttsEffect: ['speech'],
  ttsMaxChars: ['speech'],
};

/** Stores a /setup value; undefined goes back to the default. The web UI and /setup both come through here */
export function setSetting(guildId: string, key: SettingKey, value: string | number | boolean | null | undefined) {
  if (value === undefined) db.prepare('DELETE FROM guild_settings WHERE guild_id = ? AND key = ?').run(guildId, key);
  else {
    db.prepare('INSERT INTO guild_settings (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value').run(
      guildId,
      key,
      value === null ? '' : String(value),
    );
  }
  // Settings itself, in every tab it's open in, and any other page that shows this one
  feeds.settings.changed(guildId);
  for (const feed of SHOWN_ON[key] ?? []) feeds[feed].changed(guildId);
}

export type IdSettingKey = 'announceChannel' | 'hopOnRole' | 'freeGamesChannel' | 'saleChannel' | 'patchNotesChannel' | 'soundManagerRole' | 'ttsRole' | 'ttsChannel' | 'loopRoom' | 'musicDjRole';

/** Each volume that can go past its usual most, and the switch that lets it */
export const LOUDER = {
  soundVolume: 'soundLouder',
  ttsVolume: 'ttsLouder',
  musicVolume: 'musicLouder',
  loopVolume: 'loopLouder',
  loopTextVolume: 'loopTextLouder',
} as const;
export type LouderVolume = keyof typeof LOUDER;
/** The most a volume goes to, in percent, and how much further its switch lets it */
export const MOST_VOLUME = 200;
export const LOUDER_BY = 100;
/** How high a volume can be set in a server right now */
export const mostVolume = (guildId: string, key: LouderVolume) => MOST_VOLUME + (setting(guildId, LOUDER[key]) ? LOUDER_BY : 0);

/** Channel and role settings store '' for "deliberately none", which reads back as null */
export const idSetting = (guildId: string, key: IdSettingKey) => setting(guildId, key) || null;

/** With ALLOWED_GUILD_IDS set, the bot leaves any other server that adds it */
export const isAllowed = (guildId: string) => !config.allowedGuildIds || config.allowedGuildIds.includes(guildId);
