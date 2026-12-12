import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { containerUsage, createBridge, LEFTOVERS } from './bridge.mjs';
import { CLIP_KEEP_MS, SEARCH_KEEP_MS } from './youtube.mjs';

const TOKEN = 'music-token';
const temp = () => fs.mkdtempSync(path.join(tmpdir(), 'slopkeeper-music-'));
const quiet = () => {};
const running = [];
after(() => Promise.all(running.map((b) => b.stop())));

/**
 * Stands in for fetch.py: a song called Missing isn't found, one called Broken stops without answering, and anything else
 * is "downloaded" as a file of a kilobyte per second of song, taking 1.5 s for one called Slow. Each run is counted in runs.log
 */
const FAKE_FETCH = `
  const fs = require('node:fs');
  let raw = '';
  process.stdin.on('data', (c) => (raw += c)).on('end', () => {
    const r = JSON.parse(raw);
    if (r.match) {
      fs.appendFileSync(r.dir + '/../runs.log', 'match ' + r.title + (r.album ? ' from ' + r.album : '') + '\\n');
      if (r.title === 'Broken') return console.log(JSON.stringify({ error: 'HTTP Error 429' }));
      if (r.title === 'Missing') return console.log(JSON.stringify({ error: 'No match on YouTube or SoundCloud.', missing: true }));
      return console.log(JSON.stringify({ source: 'soundcloud', url: 'https://soundcloud.com/band/' + r.title.replace(/\\W/g, '') }));
    }
    fs.appendFileSync(r.dir + '/../runs.log', (r.uri ?? r.url ?? r.similar) + (r.info ? ' info' : r.similar ? ' similar' : r.clip ? ' clip' : '') + '\\n');
    if (r.clip && r.url.includes('missing')) return console.log(JSON.stringify({ error: 'Video unavailable', missing: true }));
    if (r.clip) {
      const file = 'TikTok-' + r.url.replace(/\\W/g, '') + '.mp4';
      fs.writeFileSync(r.dir + '/' + file, Buffer.alloc(2048));
      return console.log(JSON.stringify({ url: r.url, title: 'A Clip', artist: 'Someone', durationMs: 12000, cover: null, source: 'tiktok', file, video: true }));
    }
    if (r.similar) return console.log(JSON.stringify({ songs: [{ url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Next', artist: 'Band', durationMs: 200000, cover: null }] }));
    if (r.title === 'Broken') process.exit(1);
    if (r.title === 'Missing') return console.log(JSON.stringify({ error: 'No match on YouTube or SoundCloud.', missing: true }));
    if (r.title === 'Odd') return console.log(JSON.stringify({ file: '../escape.webm' }));
    if (r.info && r.url.includes('/playlist')) return console.log(JSON.stringify({ playlist: true, title: 'A List', count: r.count, shuffle: r.shuffle, songs: [] }));
    if (r.info) return console.log(JSON.stringify({ url: r.url, title: 'A Video', artist: 'Someone', durationMs: 61000, cover: null }));
    setTimeout(() => {
      const file = 'youtube-' + (r.uri ?? r.url).replace(/\\W/g, '') + '.webm';
      fs.writeFileSync(r.dir + '/' + file, Buffer.alloc(Math.round((r.durationMs ?? 4000) / 1000) * 1024));
      const chapters = r.url?.includes('album') ? [{ title: 'One', startMs: 0 }, { title: 'Two', startMs: 2000 }] : null;
      console.log(JSON.stringify({ file, source: 'youtube', url: 'https://www.youtube.com/watch?v=x', title: r.title ?? 'A Video', durationMs: r.durationMs ?? 4000, ...(chapters && { chapters }) }));
    }, r.title?.startsWith('Slow') ? 1500 : 30);
  });
`;
/**
 * Stands in for search.py: "broken" fails, "crash" stops without answering, "slow" takes 5 seconds, and anything else finds
 * one song named for what was asked. Each run is counted in the file SEARCH_RUNS names
 */
const FAKE_SEARCH = `
  const fs = require('node:fs');
  let raw = '';
  process.stdin.on('data', (c) => (raw += c)).on('end', () => {
    const r = JSON.parse(raw);
    fs.appendFileSync(process.env.SEARCH_RUNS, JSON.stringify(r) + '\\n');
    if (r.search === 'broken') return console.log(JSON.stringify({ error: 'YouTube Music’s page didn’t have what was expected' }));
    if (r.search === 'crash') process.exit(1);
    if (r.search === 'slow') return setTimeout(() => console.log('{"results":[]}'), 5000);
    if (r.album) return console.log(JSON.stringify({ id: r.album, title: 'An Album', songs: [] }));
    if (r.artist) return console.log(JSON.stringify({ id: r.artist, name: 'Band', songs: [], albums: [], singles: [] }));
    console.log(JSON.stringify({ results: [{ id: 'aaaaaaaaaaa', title: r.search, kind: r.kind, limit: r.limit }] }));
  });
`;
process.env.SEARCH_RUNS = path.join(temp(), 'searches.log');
const searchRuns = () => (fs.existsSync(process.env.SEARCH_RUNS) ? fs.readFileSync(process.env.SEARCH_RUNS, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
const youtubeFake = {
  fetchCommand: [process.execPath, '-e', FAKE_FETCH],
  searchCommand: [process.execPath, '-e', FAKE_SEARCH],
  versionCommand: [process.execPath, '-e', 'console.log("2026.10.26")'],
  searchVersionCommand: [process.execPath, '-e', 'console.log("1.12.4")'],
  updateCommand: null,
};

/** A bridge with a stand-in for yt-dlp */
async function bridge(options = {}) {
  const b = createBridge({ dataDir: temp(), port: 0, token: TOKEN, log: quiet, ...youtubeFake, ...options });
  running.push(b);
  await b.start();
  return { b, base: `http://127.0.0.1:${b.server.address().port}` };
}

const ask = (base, where, init = {}) => fetch(base + where, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } });

const song = (n, extra = {}) => ({ uri: `spotify:track:${String(n).padStart(22, '0')}`, title: `Song ${n}`, artist: 'Band', durationMs: 4000, ...extra });

test('everything needs the token, and the status says whether yt-dlp is ready', async () => {
  const { base } = await bridge();
  assert.equal((await fetch(`${base}/status`)).status, 401);
  assert.equal((await fetch(`${base}/status`, { headers: { authorization: 'Bearer wrong-token' } })).status, 401);
  assert.equal((await fetch(`${base}/status`, { headers: { authorization: 'Bearer music-tokem' } })).status, 401);
  assert.deepEqual(await (await ask(base, '/status')).json(), { youtube: { ready: true, version: '2026.10.26', message: '' } });
  assert.equal((await ask(base, '/command', { method: 'POST', body: '{}' })).status, 404, 'Spotify’s player is gone');
  assert.equal((await ask(base, '/audio')).status, 404);
});

test('what Spotify Soloist left behind is deleted on start, and downloaded songs are kept', async () => {
  const dataDir = temp();
  for (const dir of LEFTOVERS) fs.mkdirSync(path.join(dataDir, dir, 'inside'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'audio'));
  fs.writeFileSync(path.join(dataDir, 'audio', 'youtube-kept.webm'), 'song');
  await bridge({ dataDir });
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ['audio', 'clips']);
  assert.equal(fs.readFileSync(path.join(dataDir, 'audio', 'youtube-kept.webm'), 'utf8'), 'song');
});

const fetchSong = (base, body) => ask(base, '/fetch', { method: 'POST', body: JSON.stringify(body) });
const runs = (dataDir) => (fs.existsSync(path.join(dataDir, 'runs.log')) ? fs.readFileSync(path.join(dataDir, 'runs.log'), 'utf8').trim().split('\n') : []);

test('a song is found and downloaded into the shared folder', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  const res = await fetchSong(base, song(1));
  assert.equal(res.status, 200);
  const answer = await res.json();
  assert.equal(answer.source, 'youtube');
  assert.equal(fs.statSync(path.join(dataDir, 'audio', answer.file)).size, 4 * 1024);
});

test('each song is fetched once, however often or at once it’s asked for, and kept', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  const answers = await Promise.all([1, 2, 3].map(() => fetchSong(base, song(1)).then((r) => r.json())));
  assert.equal(new Set(answers.map((a) => a.file)).size, 1);
  await fetchSong(base, song(1));
  assert.deepEqual(runs(dataDir), [song(1).uri]);
  // Gone from the folder, it's fetched again
  fs.rmSync(path.join(dataDir, 'audio', answers[0].file));
  assert.equal((await fetchSong(base, song(1))).status, 200);
  assert.equal(runs(dataDir).length, 2);
});

test('a song asked for under another name gets its own download, and doesn’t change what the real name plays', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  await fetchSong(base, song(1, { title: 'Something Else Entirely' }));
  await fetchSong(base, song(1));
  // The stand-in names files by link; yt-dlp names them by the video it found
  assert.equal(runs(dataDir).length, 2);
  // Case and spaces don't count as another name
  await fetchSong(base, song(1, { title: ' song 1 ', artist: 'BAND' }));
  assert.equal(runs(dataDir).length, 2);
});

test('a song kept under its link alone, from before, is still played from the folder', async () => {
  const dataDir = temp();
  fs.mkdirSync(path.join(dataDir, 'audio'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'audio', 'youtube-old.webm'), 'song');
  fs.writeFileSync(path.join(dataDir, 'audio', 'index.json'), JSON.stringify({ [song(1).uri]: { file: 'youtube-old.webm', source: 'youtube', url: null, title: 'Song 1', durationMs: 4000 } }));
  const { base } = await bridge({ dataDir });
  const answer = await (await fetchSong(base, song(1))).json();
  assert.equal(answer.file, 'youtube-old.webm');
  assert.deepEqual(runs(dataDir), []);
});

test('the least recently played audio goes once the folder is over its cap', async () => {
  const dataDir = temp();
  // Room for two four-second songs
  const { base } = await bridge({ dataDir, cacheBytes: 9 * 1024 });
  const file = async (n) => (await (await fetchSong(base, song(n))).json()).file;
  const one = await file(1);
  await sleep(20);
  const two = await file(2);
  await sleep(20);
  await file(1);
  await sleep(20);
  await file(3);
  const left = fs.readdirSync(path.join(dataDir, 'audio')).filter((f) => f !== 'index.json');
  assert.deepEqual(left.sort(), [one, path.basename(left.find((f) => f.includes('3')))].sort(), 'song 2 went, as song 1 was played since');
  assert.ok(!left.includes(two));
  await file(2);
  assert.equal(runs(dataDir).filter((r) => r === song(2).uri).length, 2, 'and is fetched again when it’s wanted');
});

test('a song bigger than the whole cap is still kept, since it’s about to play', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir, cacheBytes: 1024 });
  const { file } = await (await fetchSong(base, song(1))).json();
  assert.ok(fs.existsSync(path.join(dataDir, 'audio', file)));
});

test('a song with no match, a failing yt-dlp and an odd answer each say so', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  const missing = await fetchSong(base, song(1, { title: 'Missing' }));
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /No match/);
  const broken = await fetchSong(base, song(2, { title: 'Broken' }));
  assert.equal(broken.status, 502);
  assert.match((await broken.json()).error, /without an answer/);
  assert.equal((await fetchSong(base, song(3, { title: 'Odd' }))).status, 502);
  assert.ok(!fs.existsSync(path.join(dataDir, 'escape.webm')));
  assert.equal((await fetchSong(base, { title: 'no uri' })).status, 400);
  assert.equal((await fetchSong(base, { url: 'file:///etc/passwd' })).status, 400);
  assert.equal((await ask(base, '/fetch', { method: 'POST', body: '{' })).status, 400);
  assert.equal((await fetch(`${base}/fetch`, { method: 'POST', body: JSON.stringify(song(4)) })).status, 401);
});

const matchSong = (base, body) => ask(base, '/match', { method: 'POST', body: JSON.stringify(body) });

test('a song is looked up without downloading, kept, and later downloaded from where it was found', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  const found = await matchSong(base, song(1));
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), { source: 'soundcloud', url: 'https://soundcloud.com/band/Song1' });
  assert.equal((await (await matchSong(base, song(1))).json()).kept, true);
  assert.deepEqual(runs(dataDir), ['match Song 1'], 'asked once');
  // Its turn to play downloads that link, without searching again
  assert.equal((await fetchSong(base, song(1))).status, 200);
  assert.deepEqual(runs(dataDir), ['match Song 1', 'https://soundcloud.com/band/Song1']);
  // Downloaded, it's where it came from
  assert.equal((await (await matchSong(base, song(1))).json()).kept, true);
  assert.equal(runs(dataDir).length, 2);
});

test('a song that can’t be found is kept as missing, and one that fails isn’t kept', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  const missing = await matchSong(base, song(1, { title: 'Missing' }));
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /No match/);
  // Its turn to play says so at once
  assert.equal((await fetchSong(base, song(1, { title: 'Missing' }))).status, 404);
  assert.deepEqual(runs(dataDir), ['match Missing']);
  assert.equal((await matchSong(base, song(2, { title: 'Broken' }))).status, 502);
  assert.equal((await matchSong(base, song(2, { title: 'Broken' }))).status, 502);
  assert.equal(runs(dataDir).filter((r) => r === 'match Broken').length, 2, 'asked again');
  assert.equal((await matchSong(base, { url: 'https://www.youtube.com/watch?v=abc' })).status, 400, 'a link is no song to look up');
});

test('a song’s album goes with it to be looked up', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  await matchSong(base, song(1, { album: 'An Album' }));
  await matchSong(base, song(2, { album: 42 }));
  assert.deepEqual(runs(dataDir), ['match Song 1 from An Album', 'match Song 2']);
});

test('a link can be looked up without downloading, and downloaded when it plays', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  const url = 'https://www.youtube.com/watch?v=abc';
  const info = await ask(base, '/lookup', { method: 'POST', body: JSON.stringify({ url }) });
  assert.deepEqual(await info.json(), { url, title: 'A Video', artist: 'Someone', durationMs: 61000, cover: null });
  assert.equal(fs.readdirSync(path.join(dataDir, 'audio')).length, 0);
  assert.equal((await fetchSong(base, { url })).status, 200);
  assert.deepEqual(runs(dataDir), [`${url} info`, url]);
});

test('a whole album’s chapters come with its download, and again when it’s played from the folder', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  const url = 'https://www.youtube.com/watch?v=album';
  const chapters = [{ title: 'One', startMs: 0 }, { title: 'Two', startMs: 2000 }];
  assert.deepEqual((await (await fetchSong(base, { url })).json()).chapters, chapters);
  const again = await (await fetchSong(base, { url })).json();
  assert.equal(again.kept, true);
  assert.deepEqual(again.chapters, chapters);
  assert.equal((await (await fetchSong(base, { url: 'https://www.youtube.com/watch?v=single' })).json()).chapters, null, 'none for a video without them');
});

test('a playlist is looked up with how many of its songs are wanted', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  const ask100 = await ask(base, '/lookup', { method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/playlist?list=PLx', count: 100 }) });
  assert.deepEqual(await ask100.json().then((a) => [a.count, a.shuffle]), [100, false]);
  const shuffled = await ask(base, '/lookup', { method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/playlist?list=PLx', count: 100, shuffle: true }) });
  assert.equal((await shuffled.json()).shuffle, true);
  const askOdd = await ask(base, '/lookup', { method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/playlist?list=PLx', count: 'lots' }) });
  assert.equal((await askOdd.json()).count, 1, 'anything but a whole number asks for one');
});

test('songs like a YouTube video are listed for Autoplay, without downloading anything', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir });
  const url = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';
  const res = await ask(base, '/similar', { method: 'POST', body: JSON.stringify({ url }) });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).songs.map((s) => s.title), ['Next']);
  assert.equal(fs.readdirSync(path.join(dataDir, 'audio')).length, 0);
  assert.deepEqual(runs(dataDir), [`${url} similar`]);
  const bad = await ask(base, '/similar', { method: 'POST', body: JSON.stringify({ uri: 'spotify:track:1' }) });
  assert.equal(bad.status, 400, 'it takes a link');
});

test('without a working yt-dlp, fetching says why', async () => {
  const { b, base } = await bridge({ versionCommand: [process.execPath, '-e', 'process.exit(1)'], updateCommand: [process.execPath, '-e', 'process.exit(1)'] });
  assert.equal(b.status.youtube.ready, false);
  const res = await fetchSong(base, song(1));
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /yt-dlp didn’t run/);
});

test('GET /stats says what the container uses, and a download says how long yt-dlp took', async () => {
  const cgroup = temp();
  fs.writeFileSync(path.join(cgroup, 'memory.current'), '300000000\n');
  fs.writeFileSync(path.join(cgroup, 'memory.max'), 'max\n');
  fs.writeFileSync(path.join(cgroup, 'memory.stat'), 'inactive_file 100000000\n');
  fs.writeFileSync(path.join(cgroup, 'cpu.stat'), 'usage_usec 1500000\n');
  fs.writeFileSync(path.join(cgroup, 'cpu.pressure'), 'some avg10=0.00 avg60=0.00 avg300=0.00 total=250000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
  const { base } = await bridge({ cgroupDir: cgroup });
  assert.equal((await fetch(`${base}/stats`)).status, 401);
  assert.deepEqual(await (await ask(base, '/stats')).json(), {
    memoryBytes: 200000000,
    memoryLimitBytes: null,
    cpuSeconds: 1.5,
    stallSeconds: { cpu: 0.25, memory: null, io: null },
    cpuPeriods: 0,
    throttledPeriods: 0,
    oomKills: null,
    ready: true,
  });
  const first = await fetchSong(base, song(7));
  assert.match(first.headers.get('server-timing'), /^ytdlp;dur=\d+\.\d$/);
  assert.equal((await first.json()).kept, undefined);
  const again = await fetchSong(base, song(7));
  assert.equal(again.headers.get('server-timing'), null, 'a song it had took no yt-dlp');
  assert.equal((await again.json()).kept, true);
  const outside = containerUsage(path.join(cgroup, 'none'));
  assert.ok(outside.memoryBytes > 0 && outside.memoryLimitBytes === null);
});

const clip = (base, url) => ask(base, '/clip', { method: 'POST', body: JSON.stringify({ url }) });

test('a video for the soundboard is downloaded into its own folder, once, and kept a while', async () => {
  const dataDir = temp();
  const { base } = await bridge({ dataDir, cacheBytes: 1024 });
  const url = 'https://www.tiktok.com/@someone/video/123';
  const res = await clip(base, url);
  assert.equal(res.status, 200);
  const answer = await res.json();
  assert.deepEqual(answer, { file: 'TikTok-httpswwwtiktokcomsomeonevideo123.mp4', source: 'tiktok', url, title: 'A Clip', artist: 'Someone', durationMs: 12000, video: true });
  assert.ok(fs.existsSync(path.join(dataDir, 'clips', answer.file)));
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'audio')), [], 'the music cache is left alone');
  const again = await Promise.all([clip(base, url), clip(base, url)].map((p) => p.then((r) => r.json())));
  assert.deepEqual(again.map((a) => a.kept), [true, true]);
  assert.deepEqual(runs(dataDir), [`${url} clip`]);
  // Over its cap, the music cache still doesn't count it
  await fetchSong(base, song(1));
  assert.ok(fs.existsSync(path.join(dataDir, 'clips', answer.file)));
});

test('videos nobody asked for in an hour are deleted, and the rest kept', async () => {
  const dataDir = temp();
  const { b, base } = await bridge({ dataDir });
  const old = (await (await clip(base, 'https://www.tiktok.com/@a/video/1')).json()).file;
  const fresh = (await (await clip(base, 'https://www.tiktok.com/@a/video/2')).json()).file;
  const then = new Date(Date.now() - CLIP_KEEP_MS - 1000);
  fs.utimesSync(path.join(dataDir, 'clips', old), then, then);
  fs.writeFileSync(path.join(dataDir, 'clips', 'half.mp4.part'), '');
  fs.utimesSync(path.join(dataDir, 'clips', 'half.mp4.part'), then, then);
  // Each new download sweeps first
  await clip(base, 'https://www.tiktok.com/@a/video/3');
  const left = fs.readdirSync(path.join(dataDir, 'clips')).sort();
  assert.ok(!left.includes(old) && !left.includes('half.mp4.part'));
  assert.ok(left.includes(fresh));
  const index = JSON.parse(fs.readFileSync(path.join(dataDir, 'clips', 'index.json'), 'utf8'));
  assert.deepEqual(Object.keys(index).sort(), ['https://www.tiktok.com/@a/video/2', 'https://www.tiktok.com/@a/video/3']);
  // Asked for again once it's gone, it's downloaded again
  assert.equal((await clip(base, 'https://www.tiktok.com/@a/video/1')).status, 200);
  assert.equal(runs(dataDir).filter((r) => r.endsWith('/1 clip')).length, 2);
  assert.ok(b.status.youtube.ready);
});

test('a video that can’t be had, or a link that isn’t one, says so', async () => {
  const { base } = await bridge();
  const missing = await clip(base, 'https://www.tiktok.com/@a/video/missing');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'Video unavailable');
  assert.equal((await clip(base, 'file:///etc/passwd')).status, 400);
  assert.equal((await ask(base, '/clip', { method: 'POST', body: JSON.stringify({ uri: 'spotify:track:1' }) })).status, 400);
});

const searchFor = (base, body) => ask(base, '/search', { method: 'POST', body: JSON.stringify(body) });

test('it searches YouTube Music for songs, albums and artists, and reads an album or artist, keeping answers a few minutes', async (t) => {
  const { base } = await bridge();
  const before = searchRuns().length;
  const res = await searchFor(base, { search: '  the   strokes ', kind: 'artist' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('server-timing'), /^search;dur=\d+(\.\d+)?$/);
  assert.deepEqual(await res.json(), { results: [{ id: 'aaaaaaaaaaa', title: 'the strokes', kind: 'artist', limit: 10 }] });
  // Asked again, the same way or spaced differently, it's answered from what was kept
  const again = await searchFor(base, { search: 'the strokes', kind: 'artist', limit: 10 });
  assert.equal(again.headers.get('server-timing'), null);
  assert.deepEqual((await again.json()).results[0].title, 'the strokes');
  assert.deepEqual(await (await searchFor(base, { album: 'MPREb_tc3z4MYeOpY' })).json(), { id: 'MPREb_tc3z4MYeOpY', title: 'An Album', songs: [] });
  assert.equal((await (await searchFor(base, { artist: 'UC8N13xhRG78YQK7Ppc4Ytrg' })).json()).name, 'Band');
  assert.deepEqual(searchRuns().slice(before), [{ search: 'the strokes', kind: 'artist', limit: 10 }, { album: 'MPREb_tc3z4MYeOpY' }, { artist: 'UC8N13xhRG78YQK7Ppc4Ytrg' }]);

  // A few minutes later it's asked again
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + SEARCH_KEEP_MS + 1000 });
  await searchFor(base, { search: 'the strokes', kind: 'artist' });
  t.mock.timers.reset();
  assert.equal(searchRuns().length - before, 4);
});

test('a search that isn’t one is refused, and one that fails says so and isn’t kept', async () => {
  const { base } = await bridge();
  for (const wrong of [{}, { search: '', kind: 'song' }, { search: 'x', kind: 'playlist' }, { search: 'x', kind: 'song', limit: 11 }, { search: 'x'.repeat(201), kind: 'song' }, { album: '../etc' }, { artist: 'a b' }]) {
    assert.equal((await searchFor(base, wrong)).status, 400, JSON.stringify(wrong));
  }
  const before = searchRuns().length;
  for (let i = 0; i < 2; i++) {
    const res = await searchFor(base, { search: 'broken', kind: 'song' });
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /didn’t have what was expected/);
  }
  assert.equal(searchRuns().length - before, 2);
  const crashed = await searchFor(base, { search: 'crash', kind: 'song' });
  assert.equal(crashed.status, 502);
  assert.match((await crashed.json()).error, /^The search stopped without an answer/);
});

test('a search doesn’t wait behind downloads, and gives up when YouTube Music is slow', async () => {
  const { base } = await bridge({ searchTimeoutMs: 300 });
  // Both download slots busy with songs that take a while
  const downloads = [1, 2].map((n) => fetchSong(base, song(n, { title: `Slow ${n}` })));
  await sleep(100);
  const started = Date.now();
  assert.equal((await searchFor(base, { search: 'quick', kind: 'song' })).status, 200);
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  const slow = await searchFor(base, { search: 'slow', kind: 'song' });
  assert.equal(slow.status, 502);
  await Promise.all(downloads);
});

test('ytmusicapi’s version is logged when it starts', async () => {
  const lines = [];
  await bridge({ log: (...args) => lines.push(args.join(' ')) });
  await sleep(200);
  assert.ok(lines.includes('ytmusicapi 1.12.4'), lines.join('\n'));
});
