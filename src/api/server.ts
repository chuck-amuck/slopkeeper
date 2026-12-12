import { ChannelType, type Guild, type VoiceChannel } from 'discord.js';
import { type IncomingMessage } from 'node:http';
import { config } from '../config.ts';
import { linkWebUser, logActivity, recentActivity, webUser, webUserFor } from '../activity.ts';
import { chatNote, chatNotes, noteOf, setNote } from '../features/chat.ts';
import { cancelReminder, chatReminders } from '../features/chatReminders.ts';
import { effects, voices } from '../features/say.ts';
import { canGiveRole } from '../util.ts';
import { checkSetting, GROUPS, LABELS, LIMITS, limitsOf, POSTING_CHANNELS, SECTIONS, settingProblems, show, source, STEPS } from '../features/setup.ts';
import { afterSettingsChanged } from '../features/soundboard.ts';
import { listSounds } from '../features/soundLibrary.ts';
import { loopBotStatus, loopSpeechProblem } from '../features/loopRoom.ts';
import { DEFAULTS, setSetting, setting, type SettingKey } from '../settings.ts';
import { profiles } from '../features/chatProfiles.ts';
import { type Ask, Refused, asking, by, channelName, listed, memberIn, nameOf, plain, readJson, textChannels, whoDid } from './common.ts';

// The management API for settings, who’s signed in, and the activity history

const TIME_ZONES = Intl.supportedValuesOf('timeZone');

const ACTIVITY_PAGE = 50;

function settingList(guild: Guild) {
  const keys = Object.keys(DEFAULTS) as SettingKey[];
  return {
    settings: keys.map((key) => ({
      key,
      label: LABELS[key],
      value: setting(guild.id, key),
      default: DEFAULTS[key],
      source: source(guild.id, key),
      limits: Object.hasOwn(LIMITS, key) ? limitsOf(guild.id, key as keyof typeof LIMITS) : null,
      step: STEPS[key as keyof typeof LIMITS] ?? 1,
    })),
    groups: GROUPS,
    // Which groups go together in the web UI's sections
    sections: SECTIONS,
    channels: textChannels(guild),
    voiceChannels: [...guild.channels.cache.values()]
      .filter((c): c is VoiceChannel => c.type === ChannelType.GuildVoice && c.id !== guild.afkChannelId && listed(guild)(c))
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .map((c) => ({ id: c.id, name: channelName(guild, c) })),
    sounds: listSounds(guild.id).map((s) => s.name),
    roles: [...guild.roles.cache.values()]
      .filter((r) => r.id !== guild.id && !r.managed)
      .sort((a, b) => b.position - a.position)
      // Discord only lets the bot hand out roles below its own highest one
      .map((r) => ({ id: r.id, name: r.name, canGive: canGiveRole(guild, r.id) })),
    timeZones: TIME_ZONES,
    problems: settingProblems(guild),
    postChannels: POSTING_CHANNELS,
    voices: voices().map(({ id, name }) => ({ id, name })),
    // For the Profile picker. The Profiles card asks for the rest
    profiles: profiles().map(({ id, name }) => ({ id, name })),
    effects: effects().map(({ id, name }) => ({ id, name })),
    // Whether there's a voice container, without which there are no voices to add
    speech: Boolean(config.voiceUrl),
    // Whether there's an API key for answering in chat, this month's answers, and what it remembers about people
    chat: { ...chatNote(guild.id), notes: chatNotes(guild), reminders: chatReminders(guild) },
  };
}

/** Who's signed in, and which Discord member they said they are. Links aren't per server, since Discord ids aren't */
export async function handleMe(guild: Guild, req: IncomingMessage) {
  const who = asking.getStore();
  if (req.method === 'GET') {
    const user = who && webUser(who.email);
    return { me: who ? { name: who.name, userId: user?.userId && guild.members.cache.has(user.userId) ? user.userId : null } : null };
  }
  if (!who) throw new Refused(403, 'Only people signed in through Pangolin can say who they are.');
  const linked = webUser(who.email)?.userId;
  if (req.method === 'PUT') {
    const member = memberIn(guild, String((await readJson(req)).userId));
    const other = webUserFor(member.id);
    if (other && other.email !== who.email) throw new Refused(409, `Someone else has already said they’re ${member.displayName}.`);
    linkWebUser(who.email, member.id);
    if (linked !== member.id) logActivity(guild.id, by(), `Linked the web sign-in for ${who.name} to ${member.displayName}`);
    return { me: { name: who.name, userId: member.id } };
  }
  if (req.method === 'DELETE') {
    linkWebUser(who.email, null);
    if (linked) logActivity(guild.id, by(), `Unlinked the web sign-in for ${who.name} from ${nameOf(guild, linked)}`);
    return { me: { name: who.name, userId: null } };
  }
  throw new Refused(405, 'Not here.');
}

/** A page of the log, newest first, from before the entry with id `before` if given */
export function activityList(guild: Guild, before?: number) {
  const rows = recentActivity(guild.id, ACTIVITY_PAGE + 1, before);
  return {
    timeZone: setting(guild.id, 'timezone'),
    entries: rows.slice(0, ACTIVITY_PAGE).map((r) => ({ id: r.id, at: r.at, who: whoDid(guild, r.actor), action: plain(guild, r.action) })),
    more: rows.length > ACTIVITY_PAGE,
  };
}

/** Every setting with its choices and problems, as Settings shows them */
export async function settingsNow(guild: Guild) {
  return { ...settingList(guild), loopBot: await loopBotStatus(guild.id) };
}

export async function handleSettings(guild: Guild, req: IncomingMessage, key?: string) {
  if (key === undefined) {
    if (req.method === 'GET') return settingsNow(guild);
    throw new Refused(405, 'Not here.');
  }
  if (!Object.hasOwn(DEFAULTS, key)) throw new Refused(404, 'No such setting.');
  const settingKey = key as SettingKey;
  const settled = () => afterSettingsChanged(guild, [settingKey]);
  if (req.method === 'DELETE') {
    setSetting(guild.id, settingKey, undefined);
    logActivity(guild.id, by(), `Put ${LABELS[settingKey]} back to the default`);
    const renamed = await settled();
    return renamed ? { warning: plain(guild, renamed) } : {};
  }
  if (req.method !== 'PUT') throw new Refused(405, 'Not here.');
  const checked = checkSetting(guild, settingKey, (await readJson(req)).value);
  if ('error' in checked) throw new Refused(400, plain(guild, checked.error));
  setSetting(guild.id, settingKey, checked.value);
  logActivity(guild.id, by(), `Set ${LABELS[settingKey]} to ${show(settingKey, setting(guild.id, settingKey))}`);
  const renamed = await settled();
  // The speech is made now, so a voice container that's down shows here rather than as silence in the room
  const speechProblem = settingKey === 'loopText' || settingKey === 'loopVoice' || settingKey === 'loopEffect' ? await loopSpeechProblem(guild) : null;
  return { warning: (checked.warning && plain(guild, checked.warning)) || speechProblem || (renamed && plain(guild, renamed)) || undefined };
}

/** What chat remembers about people: listed, and forgotten one person at a time */
function handleChatNotes(guild: Guild, req: IncomingMessage, userId?: string) {
  if (userId === undefined && req.method === 'GET') return { notes: chatNotes(guild) };
  if (userId !== undefined && req.method === 'DELETE') {
    if (noteOf(guild.id, userId) === null) throw new Refused(404, 'It doesn’t remember anything about them.');
    setNote(guild.id, userId, '');
    logActivity(guild.id, by(), `Had the bot forget what it remembered about ${guild.members.cache.get(userId)?.displayName ?? 'someone who left'}`);
    return { notes: chatNotes(guild) };
  }
  throw new Refused(405, 'Not here.');
}

/** Reminders set in chat: listed, and cancelled one at a time */
function handleChatReminders(guild: Guild, req: IncomingMessage, id?: string) {
  if (id === undefined && req.method === 'GET') return { reminders: chatReminders(guild) };
  if (id !== undefined && req.method === 'DELETE') {
    const forWhom = cancelReminder(guild, Number(id));
    if (forWhom === null) throw new Refused(404, 'That reminder isn’t waiting any more.');
    logActivity(guild.id, by(), `Cancelled a reminder for ${forWhom}`);
    return { reminders: chatReminders(guild) };
  }
  throw new Refused(405, 'Not here.');
}

export async function serverRoutes({ client, guild, req, res, url, section, rest }: Ask) {
  if (section === 'chat-notes' && rest.length <= 1) return handleChatNotes(guild, req, rest[0]);
  if (section === 'chat-reminders' && rest.length <= 1) return handleChatReminders(guild, req, rest[0]);
  if (section === 'settings' && rest.length <= 1) return handleSettings(guild, req, rest[0]);
  if (section === 'activity' && !rest.length && req.method === 'GET') return activityList(guild, Number(url.searchParams.get('before')) || undefined);
  if (section === 'me' && !rest.length) return handleMe(guild, req);
  throw new Refused(404, 'Not found.');
}
