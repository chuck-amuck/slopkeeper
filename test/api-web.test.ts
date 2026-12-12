import './helpers.ts';
import { Events, PermissionFlagsBits } from 'discord.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
import path from 'node:path';
import { webApi } from '../src/api.ts';
import { followVoice } from '../src/api/live.ts';
import { config } from '../src/config.ts';
import { db } from '../src/db.ts';
import { logActivity } from '../src/activity.ts';
import { feeds } from '../src/changes.ts';
import * as discordBoard from '../src/discordSounds.ts';
import { libraryChanged, recordPlay, soundGain } from '../src/features/soundLibrary.ts';
import { setting, setSetting } from '../src/settings.ts';
import { GUILD, TOKEN, as, base, client, guild, ok, onlyOnDiscord, panelEdits, planned, postNight, quietWav, refused, setFake, soundFolder, sounds, upload } from './apiFixture.ts';

// Signing in, who’s who, settings, activity, voice channels, live updates and the API server itself

test('every route needs the token', async () => {
  for (const authorization of [undefined, 'Bearer wrong', TOKEN]) {
    const res = await fetch(`${base}/guilds`, { headers: authorization ? { authorization } : {} });
    assert.equal(res.status, 401);
  }
  const res = await fetch(`${base}/guilds/${GUILD}/settings/timezone`, { method: 'PUT', body: '{"value":"UTC"}' });
  assert.equal(res.status, 401);
  assert.notEqual(setting(GUILD, 'timezone'), 'UTC');
});

test('reports each setting with where it comes from', async () => {
  setSetting(GUILD, 'hopOnMinPeople', 4);
  const { settings, channels, roles: listed, timeZones } = await ok(`/guilds/${GUILD}/settings`);
  const min = settings.find((s: any) => s.key === 'hopOnMinPeople');
  assert.deepEqual([min.value, min.default, min.source, min.limits], [4, 2, 'set here', [2, 25]]);
  assert.equal(settings.find((s: any) => s.key === 'recapMinMinutes').source, 'default');
  assert.deepEqual(channels.map((c: any) => c.name), ['first', 'second']);
  assert.deepEqual(listed.map((r: any) => r.name), ['Mods', 'Gamers']);
  assert.ok(timeZones.includes('America/Chicago'));
});

test('changes and resets a setting', async () => {
  await ok(`/guilds/${GUILD}/settings/hopOnMinPeople`, { method: 'PUT', json: { value: 5 } });
  assert.equal(setting(GUILD, 'hopOnMinPeople'), 5);
  await ok(`/guilds/${GUILD}/settings/hopOnMinPeople`, { method: 'DELETE' });
  assert.equal(setting(GUILD, 'hopOnMinPeople'), 2);
});

test('Settings keeps up: its live update wakes for any setting, and for the sounds its pickers list', async () => {
  const since = async (version: string) => (await ok(`/guilds/${GUILD}/updates?settings=${encodeURIComponent(version)}`)).settings;
  const value = (fresh: { settings: { key: string; value: unknown }[] }) => fresh.settings.find((s) => s.key === 'hopOnMinPeople')!.value;
  const first = await since('');
  assert.equal(value(first), 2);
  assert.deepEqual(Object.keys(first).filter((k) => ['channels', 'roles', 'problems', 'voices', 'profiles', 'sounds'].includes(k)).length, 6, 'all /settings has');
  let version: string = first.version;
  const next = async (change: () => unknown) => {
    const waiting = since(version);
    await change();
    const fresh = await waiting;
    assert.notEqual(fresh.version, version);
    version = fresh.version;
    return fresh;
  };
  assert.equal(value(await next(() => ok(`/guilds/${GUILD}/settings/hopOnMinPeople`, { method: 'PUT', json: { value: 6 } }))), 6);
  assert.equal(value(await next(() => ok(`/guilds/${GUILD}/settings/hopOnMinPeople`, { method: 'DELETE' }))), 2);
  // As from /setup
  assert.equal(value(await next(() => setSetting(GUILD, 'hopOnMinPeople', 3))), 3);
  setSetting(GUILD, 'hopOnMinPeople', undefined);
  version = feeds.settings.version(GUILD);
  // The sounds changing, which the join sound and looping room pickers list. A play isn't a change
  await next(() => libraryChanged(GUILD));
  recordPlay(GUILD, 'u1', 'horn');
  assert.equal(feeds.settings.version(GUILD), version);
});

test('holds settings to the limits /setup has', async () => {
  const put = (key: string, value: unknown) => ({ url: `/guilds/${GUILD}/settings/${key}`, init: { method: 'PUT', json: { value } } });
  for (const [key, value] of [
    ['hopOnMinPeople', 1],
    ['hopOnMinPeople', 26],
    ['hopOnMinPeople', 2.5],
    ['hopOnMinPeople', '3'],
    ['weeklyPostDay', 7],
    ['weeklyPostHour', 24],
    ['sessionGraceMin', 0],
    ['recapMinMinutes', 601],
    ['gameNightReminderMin', -1],
    ['timezone', 'Mars/Olympus'],
    ['steamCountry', 'usa'],
    ['freeGames', 'yes'],
    ['announceChannel', 'v1'],
    ['announceChannel', 'nope'],
    ['hopOnRole', GUILD],
    ['hopOnRole', 'r2'],
    ['hopOnRole', 'nope'],
  ] as const) {
    const { url, init } = put(key, value);
    await refused(400, url, init);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM guild_settings').get() as any).n, 0, `${key} ${value}`);
  }
  await refused(404, `/guilds/${GUILD}/settings/constructor`, { method: 'PUT', json: { value: 1 } });
  await refused(400, `/guilds/${GUILD}/settings/hopOnMinPeople`, { method: 'PUT', body: 'not json' });
});

test('refuses a channel the bot can’t post in, naming it in plain text', async () => {
  setFake({ permitted: [PermissionFlagsBits.ViewChannel] });
  const error = await refused(400, `/guilds/${GUILD}/settings/announceChannel`, { method: 'PUT', json: { value: '111' } });
  assert.equal(error, 'I can’t post in #first yet. Give my role Send Messages, Embed Links there, then run this again.');
});

test('says when people will have to get the hop-on role from an admin', async () => {
  const { warning } = await ok(`/guilds/${GUILD}/settings/hopOnRole`, { method: 'PUT', json: { value: '333' } });
  assert.match(warning, /can’t hand out @Mods myself, so .*notify will ask people to get it from an admin/);
  assert.equal(setting(GUILD, 'hopOnRole'), '333');
  assert.equal((await ok(`/guilds/${GUILD}/settings/hopOnRole`, { method: 'PUT', json: { value: 'r1' } })).warning, undefined);
});

test('stores values in the form /setup does', async () => {
  await ok(`/guilds/${GUILD}/settings/steamCountry`, { method: 'PUT', json: { value: 'GB' } });
  assert.equal(setting(GUILD, 'steamCountry'), 'gb');
  await ok(`/guilds/${GUILD}/settings/freeGames`, { method: 'PUT', json: { value: true } });
  assert.equal(setting(GUILD, 'freeGames'), true);
  await ok(`/guilds/${GUILD}/settings/monthlyRecap`, { method: 'PUT', json: { value: false } });
  assert.equal(setting(GUILD, 'monthlyRecap'), false);
  await ok(`/guilds/${GUILD}/settings/timezone`, { method: 'PUT', json: { value: ' Europe/London ' } });
  assert.equal(setting(GUILD, 'timezone'), 'Europe/London');
});

test('lists voice channels with people in them, busiest first, without bots or the AFK channel', async () => {
  assert.deepEqual((await ok(`/guilds/${GUILD}/voice`)).channels, [
    { id: '702', name: 'Gaming', people: ['Ana', 'Ben'] },
    { id: '701', name: 'General', people: ['Ana'] },
  ]);
});

test('stays off without a token', async () => {
  const listening = mock.fn();
  await webApi.setup?.({ ...(client as object), on: listening } as never);
  await assert.rejects(fetch(`http://127.0.0.1:${config.apiPort}/guilds`, { headers: { authorization: `Bearer ${TOKEN}` } }));
  webApi.shutdown?.();
});

test('listens on the configured port with a token, and stops on shutdown', async () => {
  const url = 'http://127.0.0.1:18787/guilds';
  Object.assign(config, { apiToken: TOKEN, apiPort: 18787 });
  await webApi.setup?.(client);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
  webApi.shutdown?.();
  Object.assign(config, { apiToken: null });
  await assert.rejects(fetch(url));
});

test('a read never changes anything', async () => {
  await upload('horn');
  setFake({ panelEdits: [] });
  await sounds();
  await ok(`/guilds/${GUILD}/settings`);
  assert.equal(panelEdits.length, 0);
  assert.ok(readFileSync(path.join(soundFolder, 'horn.wav')).length > 0);
});

test('turning even volume off and on applies to playback and Discord’s copies', async () => {
  await upload('quiet', 'q.wav', quietWav() as BodyInit);
  const levelled = onlyOnDiscord().volume;
  await ok(`/guilds/${GUILD}/settings/evenVolume`, { method: 'PUT', json: { value: false } });
  assert.equal(soundGain(GUILD, 'quiet'), 1);
  assert.equal(onlyOnDiscord().volume, 0.5);
  await ok(`/guilds/${GUILD}/settings/evenVolume`, { method: 'DELETE' });
  assert.equal(onlyOnDiscord().volume, levelled);
});

test('names who did it in Discord, and pages back through the history', async () => {
  for (let n = 0; n < 60; n++) logActivity(GUILD, n === 0 ? 'u1' : 'gone', `Change ${n}`);
  const first = await ok(`/guilds/${GUILD}/activity`);
  assert.equal(first.entries.length, 50);
  assert.equal(first.more, true);
  assert.equal(first.entries[0].action, 'Change 59');
  assert.equal(first.entries[0].who, 'Someone who left');
  const rest = await ok(`/guilds/${GUILD}/activity?before=${first.entries[49].id}`);
  assert.equal(rest.entries.length, 10);
  assert.equal(rest.more, false);
  assert.equal(rest.entries[9].action, 'Change 0');
  assert.equal(rest.entries[9].who, 'Ana');
});

const whoDid = async () => (await ok(`/guilds/${GUILD}/activity`)).entries.map((e: any) => [e.who, e.action]);

test('credits changes to whoever Pangolin signed in, and Web UI to anyone else', async () => {
  await ok(`/guilds/${GUILD}/settings/hopOnCooldownMin`, { method: 'PUT', json: { value: 5 }, headers: as('chuck@example.com', 'Chuck Z') });
  await ok(`/guilds/${GUILD}/settings/hopOnCooldownMin`, { method: 'PUT', json: { value: 6 }, headers: as('pat@example.com') });
  await ok(`/guilds/${GUILD}/settings/hopOnCooldownMin`, { method: 'PUT', json: { value: 7 } });
  assert.deepEqual(await whoDid(), [
    ['Web UI', 'Set Hop-on cooldown to 7 min'],
    ['pat@example.com', 'Set Hop-on cooldown to 6 min'],
    ['Chuck Z', 'Set Hop-on cooldown to 5 min'],
  ]);
});

test('a sign-in name keeps up with Pangolin, and isn’t mangled', async () => {
  await ok(`/guilds/${GUILD}/settings/hopOnCooldownMin`, { method: 'PUT', json: { value: 5 }, headers: as('jose@example.com', 'Jose') });
  await ok(`/guilds/${GUILD}/sounds`, { headers: as('jose@example.com', 'José Ñandú') });
  assert.deepEqual(await whoDid(), [['José Ñandú', 'Set Hop-on cooldown to 5 min']]);
});

test('a header that isn’t encoded properly names nobody', async () => {
  await ok(`/guilds/${GUILD}/settings/hopOnCooldownMin`, { method: 'PUT', json: { value: 5 }, headers: { 'x-slopkeeper-email': '%E0%A4%A' } });
  assert.deepEqual(await whoDid(), [['Web UI', 'Set Hop-on cooldown to 5 min']]);
});

test('says who’s signed in, and nobody for the home network', async () => {
  assert.deepEqual(await ok(`/guilds/${GUILD}/me`), { me: null });
  assert.deepEqual(await ok(`/guilds/${GUILD}/me`, { headers: as('chuck@example.com', 'Chuck') }), { me: { name: 'Chuck', userId: null } });
});

test('someone signed in can say which Discord member they are, and their changes show that name', async () => {
  const chuck = as('chuck@example.com', 'Chuck');
  await ok(`/guilds/${GUILD}/settings/hopOnCooldownMin`, { method: 'PUT', json: { value: 5 }, headers: chuck });
  assert.deepEqual(await ok(`/guilds/${GUILD}/me`, { method: 'PUT', json: { userId: 'u1' }, headers: chuck }), { me: { name: 'Chuck', userId: 'u1' } });
  // Saying it again changes nothing, so it isn't recorded twice
  await ok(`/guilds/${GUILD}/me`, { method: 'PUT', json: { userId: 'u1' }, headers: chuck });
  assert.deepEqual(await ok(`/guilds/${GUILD}/me`, { headers: chuck }), { me: { name: 'Chuck', userId: 'u1' } });
  assert.deepEqual(await whoDid(), [
    ['Ana', 'Linked the web sign-in for Chuck to Ana'],
    ['Ana', 'Set Hop-on cooldown to 5 min'],
  ]);

  await ok(`/guilds/${GUILD}/me`, { method: 'PUT', json: { userId: 'u2' }, headers: chuck });
  await ok(`/guilds/${GUILD}/me`, { method: 'DELETE', headers: chuck });
  assert.deepEqual(await ok(`/guilds/${GUILD}/me`, { headers: chuck }), { me: { name: 'Chuck', userId: null } });
  assert.deepEqual((await whoDid()).slice(0, 2), [
    ['Chuck', 'Unlinked the web sign-in for Chuck from Ben'],
    ['Chuck', 'Linked the web sign-in for Chuck to Ben'],
  ]);
});

test('two sign-ins can’t be the same Discord member', async () => {
  await ok(`/guilds/${GUILD}/me`, { method: 'PUT', json: { userId: 'u1' }, headers: as('chuck@example.com', 'Chuck') });
  assert.match(await refused(409, `/guilds/${GUILD}/me`, { method: 'PUT', json: { userId: 'u1' }, headers: as('pat@example.com') }), /already said they’re Ana/);
  assert.equal((await ok(`/guilds/${GUILD}/me`, { headers: as('pat@example.com') })).me.userId, null);
});

test('only someone signed in can say who they are, and only as someone in the server', async () => {
  assert.match(await refused(403, `/guilds/${GUILD}/me`, { method: 'PUT', json: { userId: 'u1' } }), /signed in through Pangolin/);
  await refused(403, `/guilds/${GUILD}/me`, { method: 'DELETE' });
  const pat = as('pat@example.com');
  await refused(404, `/guilds/${GUILD}/me`, { method: 'PUT', json: { userId: 'nobody' }, headers: pat });
  await refused(404, `/guilds/${GUILD}/me`, { method: 'PUT', json: {}, headers: pat });
  await refused(405, `/guilds/${GUILD}/me`, { method: 'POST', headers: pat });
  assert.deepEqual(await whoDid(), []);
});

test('a link to someone who left the server isn’t used', async () => {
  const chuck = as('chuck@example.com', 'Chuck');
  await ok(`/guilds/${GUILD}/me`, { method: 'PUT', json: { userId: 'u3' }, headers: chuck });
  const cy = guild.members.cache.get('u3')!;
  guild.members.cache.delete('u3');
  try {
    assert.deepEqual(await ok(`/guilds/${GUILD}/me`, { headers: chuck }), { me: { name: 'Chuck', userId: null } });
    assert.equal((await whoDid())[0][0], 'Chuck');
  } finally {
    guild.members.cache.set('u3', cy);
  }
});

test('activity stays with its server and goes after a year', async () => {
  logActivity('other', 'u1', 'Elsewhere');
  db.prepare("INSERT INTO activity (guild_id, at, actor, action) VALUES (?, ?, 'u1', 'Ancient')").run(GUILD, Date.now() - 366 * 86_400_000);
  logActivity(GUILD, 'u1', 'Recent');
  assert.deepEqual((await ok(`/guilds/${GUILD}/activity`)).entries.map((e: any) => e.action), ['Recent']);
});

test('the Nights, Activity and Soundboard tabs hear what changes them, and nothing else', async (t) => {
  t.after(() => ok(`/guilds/${GUILD}/settings/timezone`, { method: 'DELETE' }));
  t.after(() => ok(`/guilds/${GUILD}/settings/evenVolume`, { method: 'DELETE' }));
  const first = await ok(`/guilds/${GUILD}/updates?nights=&activity=&sounds=`);
  assert.deepEqual(Object.keys(first).sort(), ['activity', 'nights', 'sounds']);
  assert.ok(Array.isArray(first.nights.nights) && Array.isArray(first.activity.entries));
  assert.ok(Array.isArray(first.sounds.sounds) && Array.isArray(first.sounds.groups) && Array.isArray(first.sounds.bin.sounds), 'the library as /sounds has it, with the bin');
  const all: Record<string, string> = { nights: first.nights.version, activity: first.activity.version, sounds: first.sounds.version };
  /** What changed since the last look, which answers at once when anything did */
  const look = async () => {
    const update = await ok(`/guilds/${GUILD}/updates?${new URLSearchParams(all)}`);
    for (const [part, value] of Object.entries(update)) all[part] = (value as { version: string }).version;
    return update;
  };
  const versions = () => Object.fromEntries(Object.keys(all).map((part) => [part, feeds[part as keyof typeof feeds].version(GUILD)]));

  await upload('live-one');
  let update = await look();
  assert.deepEqual(Object.keys(update).sort(), ['activity', 'sounds']);
  assert.ok(update.sounds.sounds.some((s: { name: string }) => s.name === 'live-one'));
  assert.match(update.activity.entries[0].action, /live-one/);

  // A play isn't a change, so nobody's board redraws for one
  const before = versions();
  recordPlay(GUILD, 'u1', 'live-one');
  assert.deepEqual(versions(), before);

  // Which sounds are on Discord, however that changes
  discordBoard.link(GUILD, 'live-one', 'live-copy');
  assert.notEqual(feeds.sounds.version(GUILD), before.sounds);
  const linked = feeds.sounds.version(GUILD);
  assert.equal(discordBoard.forget('no-such-copy'), false);
  assert.equal(feeds.sounds.version(GUILD), linked, 'forgetting nothing changes nothing');
  assert.equal(discordBoard.forget('live-copy'), true);
  assert.notEqual(feeds.sounds.version(GUILD), linked);
  await look();

  await ok(`/guilds/${GUILD}/sound-groups`, { method: 'POST', json: { name: 'Live' } });
  update = await look();
  assert.deepEqual(update.sounds.groups.map((g: { name: string }) => g.name), ['Live']);
  await ok(`/guilds/${GUILD}/sounds/live-one`, { method: 'DELETE' });
  update = await look();
  assert.ok(update.sounds.bin.sounds.some((s: { name: string }) => s.name === 'live-one'), 'the bin');
  assert.ok(!update.sounds.sounds.some((s: { name: string }) => s.name === 'live-one'));

  // Settings the tabs show
  await ok(`/guilds/${GUILD}/settings/evenVolume`, { method: 'PUT', json: { value: false } });
  update = await look();
  assert.deepEqual(Object.keys(update).sort(), ['activity', 'sounds']);
  assert.equal(update.sounds.evenVolume, false);
  await ok(`/guilds/${GUILD}/settings/timezone`, { method: 'PUT', json: { value: 'Europe/London' } });
  update = await look();
  assert.deepEqual(Object.keys(update).sort(), ['activity', 'nights']);
  assert.equal(update.nights.timeZone, 'Europe/London');

  // A night planned, and someone answering
  await postNight(planned({ game: 'Live night' }));
  update = await look();
  assert.deepEqual(Object.keys(update).sort(), ['activity', 'nights']);
  const { id } = update.nights.nights.find((n: { game: string }) => n.game === 'Live night');
  await ok(`/guilds/${GUILD}/game-nights/${id}/rsvp`, { method: 'POST', json: { userId: 'u1', answer: 'maybe' } });
  update = await look();
  assert.ok('nights' in update);
  await ok(`/guilds/${GUILD}/game-nights/${id}/cancel`, { method: 'POST' });
  update = await look();
  assert.ok(!update.nights.nights.some((n: { id: number }) => n.id === id), 'cancelled');

  // Anything in the log, however it got there
  logActivity(GUILD, 'u1', 'Did a thing');
  update = await look();
  assert.deepEqual(Object.keys(update), ['activity']);
  assert.equal(update.activity.entries[0].action, 'Did a thing');
});

test('the volumes leave out what isn’t set up, so there’s no slider for it', async (t) => {
  const levels = async () => {
    const { version, most, ...each } = await ok(`/guilds/${GUILD}/volumes`);
    assert.ok(version);
    assert.deepEqual(most, { sounds: 200, speech: 200, music: 200, loopSound: 200, loopSpeech: 200 }, 'each slider stops at 200% until its switch is on');
    return each;
  };
  assert.deepEqual(await levels(), { sounds: 60, speech: null, music: null, loopSound: null, loopSpeech: null });
  const was = { ...config };
  t.after(() => Object.assign(config, was));
  Object.assign(config, { voiceUrl: 'http://voice', musicUrl: 'http://music' });
  setSetting(GUILD, 'loopRoom', '701');
  t.after(() => ['loopRoom', 'loopSound', 'loopText', 'tts'].forEach((key) => setSetting(GUILD, key as never, undefined)));
  assert.deepEqual(await levels(), { sounds: 60, speech: 100, music: 100, loopSound: null, loopSpeech: null });
  setSetting(GUILD, 'loopSound', 'airhorn');
  assert.deepEqual(await levels(), { sounds: 60, speech: 100, music: 100, loopSound: 50, loopSpeech: null });
  setSetting(GUILD, 'loopText', 'Welcome');
  setSetting(GUILD, 'tts', false);
  assert.deepEqual(await levels(), { sounds: 60, speech: null, music: 100, loopSound: 50, loopSpeech: 50 });
});

test('a volume being dragged is tried out without being saved or logged, within the setting’s limits', async (t) => {
  const printed = t.mock.method(console, 'log', () => {});
  const logged = db.prepare('SELECT COUNT(*) AS n FROM activity WHERE guild_id = ?').get(GUILD) as { n: number };
  assert.deepEqual(await ok(`/guilds/${GUILD}/volumes/music/preview`, { method: 'POST', json: { value: 25 } }), {});
  assert.deepEqual(await ok(`/guilds/${GUILD}/volumes/sounds/preview`, { method: 'POST', json: { value: 150 } }), {});
  assert.deepEqual([setting(GUILD, 'musicVolume'), setting(GUILD, 'soundVolume')], [100, 60]);
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM activity WHERE guild_id = ?').get(GUILD), logged);
  assert.equal(printed.mock.calls.filter((c) => /preview/.test(String(c.arguments[0]))).length, 0, 'not in the bot’s log, several a second');
  await refused(400, `/guilds/${GUILD}/volumes/music/preview`, { method: 'POST', json: { value: 900 } });
  await refused(400, `/guilds/${GUILD}/volumes/speech/preview`, { method: 'POST', json: { value: 'loud' } });
  await refused(404, `/guilds/${GUILD}/volumes/loopSound/preview`, { method: 'POST', json: { value: 50 } });
  await refused(405, `/guilds/${GUILD}/volumes/music/preview`);
});

test('each volume’s Louder switch lets it go 100% higher, and turning it off brings it back down', async (t) => {
  t.after(() => ['musicLouder', 'musicVolume', 'soundLouder', 'soundVolume'].forEach((key) => setSetting(GUILD, key as never, undefined)));
  const limits = async (key: string) => (await ok(`/guilds/${GUILD}/settings`)).settings.find((s: { key: string }) => s.key === key).limits;
  assert.deepEqual(await limits('musicVolume'), [0, 200]);
  await refused(400, `/guilds/${GUILD}/settings/musicVolume`, { method: 'PUT', json: { value: 250 } });
  await ok(`/guilds/${GUILD}/settings/musicLouder`, { method: 'PUT', json: { value: true } });
  assert.deepEqual(await limits('musicVolume'), [0, 300]);
  assert.deepEqual(await limits('soundVolume'), [0, 200], 'the others stay as they were');
  assert.deepEqual((await ok(`/guilds/${GUILD}/volumes`)).most, { sounds: 200, speech: 200, music: 300, loopSound: 200, loopSpeech: 200 });
  await ok(`/guilds/${GUILD}/settings/musicVolume`, { method: 'PUT', json: { value: 280 } });
  assert.deepEqual(await ok(`/guilds/${GUILD}/volumes/music/preview`, { method: 'POST', json: { value: 300 } }), {});
  await refused(400, `/guilds/${GUILD}/settings/musicVolume`, { method: 'PUT', json: { value: 310 } });
  // Below 200% it stays where it is
  await ok(`/guilds/${GUILD}/settings/soundLouder`, { method: 'PUT', json: { value: true } });
  await ok(`/guilds/${GUILD}/settings/soundVolume`, { method: 'PUT', json: { value: 150 } });
  await ok(`/guilds/${GUILD}/settings/soundLouder`, { method: 'PUT', json: { value: false } });
  assert.equal(setting(GUILD, 'soundVolume'), 150);
  // Over it, it comes down, by the switch being turned off or put back to the default
  await ok(`/guilds/${GUILD}/settings/musicLouder`, { method: 'DELETE' });
  assert.equal(setting(GUILD, 'musicVolume'), 200);
  assert.deepEqual(await limits('musicVolume'), [0, 200]);
});

test('a page’s one request for updates waits for a change, then answers with only what changed', async (t) => {
  t.after(() => ok(`/guilds/${GUILD}/music/queue`, { method: 'DELETE' }));
  assert.match(await refused(400, `/guilds/${GUILD}/updates`), /playing, music, voice/);
  // With nothing yet, everything asked for, straight away
  const first = await ok(`/guilds/${GUILD}/updates?playing=&music=&voice=`);
  assert.deepEqual(Object.keys(first).sort(), ['music', 'playing', 'voice']);
  assert.deepEqual(first.playing.playing, []);
  assert.deepEqual(first.music.queue, []);
  assert.deepEqual(first.voice.channels.map((c: { id: string }) => c.id), ['702', '701']);
  const since = (have: Record<string, string>) => `/guilds/${GUILD}/updates?${new URLSearchParams(have)}`;
  const all = { playing: first.playing.version, music: first.music.version, voice: first.voice.version };

  const waiting = ok(since(all));
  const track = { uri: `spotify:track:${'b'.repeat(22)}`, title: 'Song', artist: 'Band', album: 'Album', cover: null, durationMs: 180_000 };
  await ok(`/guilds/${GUILD}/music/queue`, { method: 'POST', json: { track } });
  const queued = await waiting;
  assert.deepEqual(Object.keys(queued), ['music']);
  assert.deepEqual(queued.music.queue.map((r: { title: string }) => r.title), ['Song']);
  assert.notEqual(queued.music.version, all.music);
  all.music = queued.music.version;

  // People coming and going, a channel renamed and a name changed in voice
  const discord = Object.assign(new EventEmitter(), { user: { id: 'bot' } });
  followVoice(discord as never);
  const guildOf = { guild: { id: GUILD } };
  const joined = ok(since(all));
  discord.emit(Events.VoiceStateUpdate, { channelId: null }, { ...guildOf, id: '1', channelId: '702' });
  const voice = await joined;
  assert.deepEqual(Object.keys(voice), ['voice']);
  all.voice = voice.voice.version;
  // A voice channel renamed, or someone's name changed, which the music page's queue shows too
  for (const [event, ...args] of [
    [Events.ChannelUpdate, { name: 'Gaming' }, { ...guildOf, name: 'Games', isDMBased: () => false, isVoiceBased: () => true }],
    [Events.GuildMemberUpdate, { partial: false, displayName: 'Ana' }, { ...guildOf, displayName: 'Anna', voice: { channelId: '702' } }],
  ] as const) {
    discord.emit(event, ...args);
    const update = await ok(since(all));
    assert.deepEqual(Object.keys(update), ['music', 'voice'], event);
    all.music = update.music.version;
    all.voice = update.voice.version;
  }
  // Muting, a text channel renamed, or a member changed but not their name don't count
  discord.emit(Events.VoiceStateUpdate, { channelId: '702' }, { ...guildOf, id: '1', channelId: '702' });
  discord.emit(Events.ChannelUpdate, { name: 'Gaming' }, { ...guildOf, name: 'Gaming', isDMBased: () => false, isVoiceBased: () => true });
  discord.emit(Events.ChannelUpdate, { name: 'chat' }, { ...guildOf, name: 'talk', isDMBased: () => false, isVoiceBased: () => false });
  discord.emit(Events.GuildMemberUpdate, { partial: false, displayName: 'Ana' }, { ...guildOf, displayName: 'Ana', voice: { channelId: '702' } });
  // The bot moving changes where the music page says it is
  discord.emit(Events.VoiceStateUpdate, { channelId: null }, { ...guildOf, id: 'bot', channelId: '702' });
  const moved = await ok(since(all));
  assert.deepEqual(Object.keys(moved).sort(), ['music', 'voice']);
  const changes = (version: string) => Number(version.split('-').at(-1));
  assert.equal(changes(moved.voice.version), changes(all.voice) + 1, 'only the bot moving counted');
  assert.equal(changes(moved.music.version), changes(all.music) + 1, 'only the bot moving counted');
  all.music = moved.music.version;
  all.voice = moved.voice.version;

  // The volumes, on the Soundboard and behind the Volume button on every page
  const { volumes } = await ok(`/guilds/${GUILD}/updates?volumes=`);
  assert.equal(volumes.sounds, 60);
  const louder = ok(since({ ...all, volumes: volumes.version }));
  await ok(`/guilds/${GUILD}/settings/soundVolume`, { method: 'PUT', json: { value: 80 } });
  const volume = await louder;
  assert.deepEqual(Object.keys(volume), ['volumes']);
  assert.equal(volume.volumes.sounds, 80);
  await ok(`/guilds/${GUILD}/settings/soundVolume`, { method: 'DELETE' });
});

test('GET /metrics answers in Prometheus’s format, with the token, and times the API’s own answers', async () => {
  assert.equal((await fetch(`${base}/metrics`)).status, 401);
  await ok(`/guilds/${GUILD}/settings`);
  const res = await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /^text\/plain; version=0\.0\.4/);
  const text = await res.text();
  assert.match(text, /^# TYPE slopkeeper_api_requests_total counter$/m);
  assert.match(text, /^slopkeeper_api_requests_total\{area="settings",status="2xx"\} \d+$/m);
  assert.match(text, /^slopkeeper_api_request_seconds_count\{area="settings"\} \d+$/m);
  assert.equal((await fetch(`${base}/metrics`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
  await fetch(`${base}/guilds/${GUILD}/no-such-area/x`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const after = await (await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } })).text();
  assert.doesNotMatch(after, /no-such-area/, 'a path the API doesn’t have counts as other');
  assert.match(after, /area="other",status="4xx"/);
});

test('the web UI reports how it’s doing to POST /perf/web', async () => {
  const send = (body: unknown) => fetch(`${base}/perf/web`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await send({ hello: 1 })).status, 400);
  assert.equal((await send({ memoryBytes: 5e7, memoryLimitBytes: 1.3e8, cpuSeconds: 2, requests: { '2xx': 3 }, botUnreachable: 0 })).status, 200);
  const text = await (await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } })).text();
  assert.match(text, /^slopkeeper_container_memory_bytes\{container="web"\} 50000000$/m);
  assert.match(text, /^slopkeeper_web_requests_total\{status="2xx"\} 3$/m);
  // Counted apart from browsers' timings, which it would otherwise outnumber
  assert.match(text, /^slopkeeper_api_requests_total\{area="perf-web",status="2xx"\} 1$/m);
});

test('what chat remembers is listed with the settings, and can be forgotten one person at a time', async () => {
  const { setNote } = await import('../src/features/chat.ts');
  setNote(GUILD, 'u1', 'Wants to be called Master.');
  const { chat } = await ok(`/guilds/${GUILD}/settings`);
  assert.deepEqual(
    chat.notes.map((n: { userId: string; name: string; note: string }) => [n.userId, n.name, n.note]),
    [['u1', 'Ana', 'Wants to be called Master.']],
  );
  await refused(404, `/guilds/${GUILD}/chat-notes/u2`, { method: 'DELETE' });
  assert.deepEqual((await ok(`/guilds/${GUILD}/chat-notes/u1`, { method: 'DELETE' })).notes, []);
  assert.deepEqual((await ok(`/guilds/${GUILD}/chat-notes`)).notes, []);
  assert.equal((await ok(`/guilds/${GUILD}/activity`)).entries[0].action, 'Had the bot forget what it remembered about Ana');
});

test('reminders set in chat are listed with the settings, soonest first, and can be cancelled', async () => {
  const { db } = await import('../src/db.ts');
  const add = (text: string, inMs: number, people: string[]) =>
    Number(
      db
        .prepare("INSERT INTO chat_reminders (guild_id, channel_id, created_by, people, text, due_at, created_at) VALUES (?, 'nowhere', 'u1', ?, ?, ?, 0)")
        .run(GUILD, JSON.stringify(people), text, Date.now() + inMs).lastInsertRowid,
    );
  const later = add('the raid', 7_200_000, ['u1', 'gone']);
  const soon = add('check the oven', 600_000, ['u1']);
  const { chat } = await ok(`/guilds/${GUILD}/settings`);
  assert.deepEqual(
    chat.reminders.map((r: { id: number; text: string; by: string; people: string[]; channel: string | null }) => [r.id, r.text, r.by, r.people, r.channel]),
    [
      [soon, 'check the oven', 'Ana', ['Ana'], null],
      [later, 'the raid', 'Ana', ['Ana', 'someone who left'], null],
    ],
  );
  assert.match(chat.reminders[0].when, /^\w+day, \w+ \d+, \d+:\d+ [AP]M /);
  assert.deepEqual((await ok(`/guilds/${GUILD}/chat-reminders/${soon}`, { method: 'DELETE' })).reminders.map((r: { id: number }) => r.id), [later]);
  assert.equal((await ok(`/guilds/${GUILD}/activity`)).entries[0].action, 'Cancelled a reminder for Ana');
  await refused(404, `/guilds/${GUILD}/chat-reminders/${soon}`, { method: 'DELETE' });
  assert.equal((await ok(`/guilds/${GUILD}/chat-reminders`)).reminders.length, 1);
  db.exec('DELETE FROM chat_reminders');
});

test('chat tried in the web UI says what it needs, who can ask and where, and checks what it’s sent', async () => {
  const start = await ok(`/guilds/${GUILD}/chat-try`);
  assert.equal(start.ready, false);
  assert.match(start.note, /ANTHROPIC_API_KEY/);
  assert.deepEqual(start.members.map((m: any) => m.name), ['Ana', 'Ben', 'Cy']);
  // With what Discord's @ list matches on, and no picture for one who hasn't set one
  assert.deepEqual(start.members[1], { id: 'u2', name: 'Ben', username: 'ben', globalName: null, avatar: null });
  assert.deepEqual(start.channels.map((c: any) => c.name), ['first', 'second']);
  assert.deepEqual([start.me, start.speech], [null, false]);
  // Answers are said aloud there only when they would be in Discord
  const was = config.voiceUrl;
  config.voiceUrl = 'http://voice';
  try {
    assert.equal((await ok(`/guilds/${GUILD}/chat-try`)).speech, false);
    setSetting(GUILD, 'chatVoice', 'also');
    assert.equal((await ok(`/guilds/${GUILD}/chat-try`)).speech, true);
  } finally {
    config.voiceUrl = was;
    setSetting(GUILD, 'chatVoice', undefined);
  }
  // The profiles to try it as, with what the bot would be called
  assert.deepEqual(start.profiles, [{ id: 'butler', name: 'Robot butler', botName: 'Slopkeeper', active: true }]);
  const asking = { text: 'roast @Ben', as: 'u1', channelId: 'c2', history: [{ from: 'you', text: 'hi', at: 1 }] };
  const post = (json: unknown) => ({ method: 'POST', headers: { 'x-slopkeeper': '1' }, json });
  assert.match(await refused(400, `/guilds/${GUILD}/chat-try`, post({ ...asking, text: '  ' })), /Type something/);
  assert.match(await refused(400, `/guilds/${GUILD}/chat-try`, post({ ...asking, text: 'x'.repeat(2001) })), /2000 characters/);
  assert.match(await refused(404, `/guilds/${GUILD}/chat-try`, post({ ...asking, as: 'nobody' })), /aren’t in this server/);
  // Not a voice channel, nor one the page doesn't offer
  for (const channelId of ['v1', 'nowhere']) assert.match(await refused(404, `/guilds/${GUILD}/chat-try`, post({ ...asking, channelId })), /text channel/);
  assert.match(await refused(400, `/guilds/${GUILD}/chat-try`, post({ ...asking, history: [{ from: 'them', text: 'hi', at: 1 }] })), /isn’t in a form/);
  assert.match(await refused(404, `/guilds/${GUILD}/chat-try`, post({ ...asking, profile: 'gone' })), /isn’t there any more/);
  assert.match(await refused(409, `/guilds/${GUILD}/chat-try`, post(asking)), /ANTHROPIC_API_KEY/);
  assert.match(await refused(409, `/guilds/${GUILD}/chat-try/speech`, post({ text: 'hello' })), /Text to speech is off/);
  await refused(405, `/guilds/${GUILD}/chat-try`, { method: 'PUT', headers: { 'x-slopkeeper': '1' }, json: asking });
});

test('chat tried in the web UI is only offered in channels everyone can see, so asking as someone else shows nothing private', async (t) => {
  const everyone = guild.roles.cache.get(GUILD)!;
  const secret = { ...(guild.channels.cache.get('c2') as object), id: 'p1', name: 'secret', permissionsFor: (who: { id: string }) => ({ has: () => who.id !== GUILD }) };
  guild.channels.cache.set('p1', secret as never);
  Object.assign(guild.roles, { everyone });
  t.after(() => {
    guild.channels.cache.delete('p1');
    delete (guild.roles as { everyone?: unknown }).everyone;
  });
  const start = await ok(`/guilds/${GUILD}/chat-try`);
  assert.deepEqual(start.channels.map((c: any) => c.name), ['first', 'second']);
  const asking = { method: 'POST', headers: { 'x-slopkeeper': '1' }, json: { text: 'what did I miss?', as: 'u1', channelId: 'p1' } };
  assert.match(await refused(404, `/guilds/${GUILD}/chat-try`, asking), /everyone here can see/);
});
