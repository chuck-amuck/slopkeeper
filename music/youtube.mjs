// Finds songs on YouTube Music, YouTube or SoundCloud with yt-dlp, and keeps their audio in a folder the bot reads, and
// searches YouTube Music with ytmusicapi. Both need updating as YouTube changes, so they're updated when the container
// starts and daily after that
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const DAY = 86_400_000;
// Searching, then downloading, rarely takes more than a few seconds
const FETCH_TIMEOUT_MS = 3 * 60_000;
const MAX_ANSWER = 64 * 1024;
// A song being played and the next one being fetched, without running many yt-dlps at once
const AT_ONCE = 2;
// Searches have their own few at once, so one never waits behind a download, and give up sooner
const SEARCHES_AT_ONCE = 4;
const SEARCH_TIMEOUT_MS = 15_000;
const MAX_SEARCH_ANSWER = 256 * 1024;
// A search's answer is kept this long, for a few at most, so asking again (as chat does, or a fallback) doesn't ask YouTube
export const SEARCH_KEEP_MS = 5 * 60_000;
const MOST_SEARCHES_KEPT = 500;
// Where a Spotify song comes from is looked up for a whole playlist when it's queued, a few at once beside downloads and
// searches, and kept for hours, found or not, so its turn to play needn't search again
const MATCHES_AT_ONCE = 2;
export const MATCH_KEEP_MS = 6 * 60 * 60_000;
// Not being found is kept for less long, as a search can come back empty while YouTube is holding back
export const MISSING_KEEP_MS = 60 * 60_000;
const MOST_MATCHES_KEPT = 2000;
const SAFE_FILE = /^[\w.-]+$/;
// A video downloaded for the soundboard's editor is kept this long after it was last asked for, and checked for this often
export const CLIP_KEEP_MS = 60 * 60_000;
const CLIP_SWEEP_MS = 10 * 60_000;

/**
 * `o.audioDir` holds the audio, `o.cacheBytes` caps it, `o.clipDir` holds videos for the soundboard, `o.fetchCommand` runs fetch.py with a request on stdin,
 * `o.searchCommand` runs search.py the same way, `o.versionCommand` and `o.searchVersionCommand` print yt-dlp's and ytmusicapi's versions, and
 * `o.updateCommand` updates both
 */
export function createFetcher(o) {
  const indexFile = path.join(o.audioDir, 'index.json');
  const clipIndexFile = path.join(o.clipDir, 'index.json');
  const state = { ready: false, version: null, message: 'Starting yt-dlp' };
  const pending = new Map();
  const lanes = {
    fetch: { most: AT_ONCE, running: 0, waiting: [] },
    search: { most: SEARCHES_AT_ONCE, running: 0, waiting: [] },
    match: { most: MATCHES_AT_ONCE, running: 0, waiting: [] },
  };
  /** Searches answered lately, by what was asked */
  const searched = new Map();
  /** Where Spotify songs come from, or that they can't be found, by songKey */
  const matched = new Map();
  let searchVersion = null;
  let updateTimer;
  let sweepTimer;
  let onChange = () => {};

  const setState = (changes) => {
    Object.assign(state, changes);
    onChange(state);
  };

  function readIndex(file = indexFile) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return {};
    }
  }

  function writeIndex(index, file = indexFile) {
    fs.writeFileSync(`${file}.new`, JSON.stringify(index));
    fs.renameSync(`${file}.new`, file);
  }

  /** Waits for a turn in its lane, so only a few downloads, and a few searches, run at once */
  async function turn(lane) {
    if (lane.running >= lane.most) await new Promise((resolve) => lane.waiting.push(resolve));
    lane.running++;
  }

  function done(lane) {
    lane.running--;
    lane.waiting.shift()?.();
  }

  /** Runs fetch.py once with a request, or search.py for a search, and returns its answer */
  async function run(request, kind = 'fetch') {
    const lane = lanes[kind];
    await turn(lane);
    try {
      const searching = kind === 'search';
      const [command, ...args] = searching ? o.searchCommand : o.fetchCommand;
      const timeout = searching ? (o.searchTimeoutMs ?? SEARCH_TIMEOUT_MS) : FETCH_TIMEOUT_MS;
      const proc = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
      let out = '';
      let err = '';
      const most = searching ? MAX_SEARCH_ANSWER : MAX_ANSWER;
      proc.stdout.on('data', (chunk) => (out = (out + chunk).slice(0, most)));
      proc.stderr.on('data', (chunk) => (err = (err + chunk).slice(-2000)));
      proc.stdin.end(JSON.stringify(searching ? request : { dir: o.audioDir, ...request }));
      const code = await new Promise((resolve) => {
        proc.once('exit', resolve);
        proc.once('error', () => resolve(-1));
      });
      try {
        return JSON.parse(out.trim().split('\n').at(-1));
      } catch {
        throw new Error(`${searching ? 'The search' : 'yt-dlp'} stopped without an answer (exit ${code}): ${err.trim().slice(-300) || 'no output'}`);
      }
    } finally {
      done(lane);
    }
  }

  /**
   * Songs, albums or artists on YouTube Music, or an album or artist read in full. An answer is kept for a few minutes,
   * and only one search runs for the same ask
   */
  async function search(request, now = Date.now()) {
    const key = JSON.stringify(request);
    const kept = searched.get(key);
    if (kept && now - kept.at < SEARCH_KEEP_MS) return { ...kept.answer, kept: true };
    if (pending.has(`search ${key}`)) return pending.get(`search ${key}`);
    const job = (async () => {
      const answer = await run(request, 'search');
      if (answer.error) return answer;
      searched.delete(key);
      searched.set(key, { at: Date.now(), answer });
      // The oldest go first
      for (const old of searched.keys()) {
        if (searched.size <= MOST_SEARCHES_KEPT) break;
        searched.delete(old);
      }
      return answer;
    })().finally(() => pending.delete(`search ${key}`));
    pending.set(`search ${key}`, job);
    return job;
  }

  /** Deletes the least recently played audio until the folder is under its cap */
  function trim(keep) {
    const index = readIndex();
    const files = fs
      .readdirSync(o.audioDir)
      .filter((name) => name !== 'index.json' && !name.endsWith('.new') && !name.endsWith('.part'))
      .map((name) => {
        const stat = fs.statSync(path.join(o.audioDir, name));
        return { name, size: stat.size, used: stat.mtimeMs };
      })
      .sort((a, b) => a.used - b.used);
    let total = files.reduce((sum, f) => sum + f.size, 0);
    for (const f of files) {
      if (total <= o.cacheBytes) break;
      if (f.name === keep) continue;
      fs.rmSync(path.join(o.audioDir, f.name), { force: true });
      total -= f.size;
    }
    const left = new Set(fs.readdirSync(o.audioDir));
    for (const [key, entry] of Object.entries(index)) if (!left.has(entry.file)) delete index[key];
    writeIndex(index);
  }

  /**
   * What a song is kept under. A Spotify song is found by the name and artist the bot sends, so those are part of it:
   * a song asked for under another name can't change what everyone else hears for that link
   */
  const songKey = (request) => (request.uri ? `${request.uri}\n${String(request.title ?? '').trim().toLowerCase()}\n${String(request.artist ?? '').trim().toLowerCase()}` : request.url);

  /** Audio for a song or link, from the folder if it's there, or found and downloaded. Only one fetch runs per song */
  async function fetchAudio(request) {
    const key = songKey(request);
    const index = readIndex();
    // Kept from before songs were kept by name too, under their link alone
    const kept = index[key] ?? (request.uri ? index[request.uri] : undefined);
    if (kept && fs.existsSync(path.join(o.audioDir, kept.file))) {
      // Marks it as just used, so it's the last to go
      const now = new Date();
      fs.utimesSync(path.join(o.audioDir, kept.file), now, now);
      return { ...kept, kept: true };
    }
    if (pending.has(key)) return pending.get(key);
    const job = (async () => {
      // A song looked up lately: from where it was found, or not looked for again
      const known = request.uri ? keptMatch(key) : undefined;
      if (known?.missing) return known;
      const fromKnown = known?.url ? await run({ url: known.url }).catch((err) => ({ error: err.message })) : null;
      let answer = fromKnown ?? (await run(request));
      // Searched for afresh when where it was found turns it down now
      if (fromKnown?.error) {
        matched.delete(key);
        answer = await run(request);
      }
      if (answer.error) return answer;
      if (typeof answer.file !== 'string' || !SAFE_FILE.test(answer.file)) throw new Error('yt-dlp named the file oddly');
      // A whole album's chapters come with it, kept so it has them when it's played again
      const entry = { file: answer.file, source: answer.source ?? null, url: answer.url ?? null, title: answer.title ?? null, durationMs: answer.durationMs ?? null, chapters: Array.isArray(answer.chapters) ? answer.chapters : null };
      writeIndex({ ...readIndex(), [key]: entry });
      trim(answer.file);
      return entry;
    })().finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
  }

  /** A Spotify song's kept lookup, while it's fresh: `{ source, url }`, or `{ error, missing }` when it wasn't found */
  function keptMatch(key, now = Date.now()) {
    const kept = matched.get(key);
    if (kept && now - kept.at < (kept.answer.missing ? MISSING_KEEP_MS : MATCH_KEEP_MS)) return kept.answer;
    matched.delete(key);
    return undefined;
  }

  /**
   * Where a Spotify song would come from, without downloading it: `{ source, url }`, or `{ error, missing: true }` when
   * nothing on YouTube or SoundCloud names it at its length. A song already downloaded comes from there. Answers are kept
   * for MATCH_KEEP_MS, and only one lookup runs for the same song
   */
  async function match(request, now = Date.now()) {
    const key = songKey(request);
    const known = keptMatch(key, now);
    if (known) return { ...known, kept: true };
    const index = readIndex();
    // Kept from before songs were kept by name too, under their link alone
    const have = index[key] ?? index[request.uri];
    if (have?.url && fs.existsSync(path.join(o.audioDir, have.file))) return { source: have.source, url: have.url, kept: true };
    if (pending.has(`match ${key}`)) return pending.get(`match ${key}`);
    const job = (async () => {
      const answer = await run({ title: request.title, artist: request.artist, durationMs: request.durationMs, album: request.album ?? '', match: true }, 'match');
      // A clear answer only: any other error may be YouTube turning it away for now
      if (answer.missing || (!answer.error && typeof answer.url === 'string')) {
        const kept = answer.missing ? { error: answer.error, missing: true } : { source: answer.source ?? null, url: answer.url };
        matched.delete(key);
        matched.set(key, { at: Date.now(), answer: kept });
        for (const old of matched.keys()) {
          if (matched.size <= MOST_MATCHES_KEPT) break;
          matched.delete(old);
        }
      }
      return answer;
    })().finally(() => pending.delete(`match ${key}`));
    pending.set(`match ${key}`, job);
    return job;
  }

  /** Deletes the soundboard's videos nobody has asked for in a while, and what yt-dlp left unfinished */
  function sweepClips(now = Date.now()) {
    let names;
    try {
      names = fs.readdirSync(o.clipDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === 'index.json') continue;
      const file = path.join(o.clipDir, name);
      try {
        if (fs.statSync(file).mtimeMs < now - CLIP_KEEP_MS) fs.rmSync(file, { force: true, recursive: true });
      } catch {}
    }
    const index = readIndex(clipIndexFile);
    const left = new Set(fs.readdirSync(o.clipDir));
    for (const [key, entry] of Object.entries(index)) if (!left.has(entry.file)) delete index[key];
    writeIndex(index, clipIndexFile);
  }

  /** A video or track downloaded for the soundboard's editor, from the folder if it was asked for lately. Only one runs per link */
  async function clip(url) {
    const kept = readIndex(clipIndexFile)[url];
    if (kept && fs.existsSync(path.join(o.clipDir, kept.file))) {
      // Asked for again, so it's kept for longer
      const now = new Date();
      fs.utimesSync(path.join(o.clipDir, kept.file), now, now);
      return { ...kept, kept: true };
    }
    const key = `clip ${url}`;
    if (pending.has(key)) return pending.get(key);
    const job = (async () => {
      // Room for the new one, before it's downloaded
      sweepClips();
      const answer = await run({ url, clip: true, dir: o.clipDir });
      if (answer.error) return answer;
      if (typeof answer.file !== 'string' || !SAFE_FILE.test(answer.file)) throw new Error('yt-dlp named the file oddly');
      const entry = {
        file: answer.file,
        source: answer.source ?? null,
        url: answer.url ?? url,
        title: answer.title ?? null,
        artist: answer.artist ?? null,
        durationMs: answer.durationMs ?? null,
        video: answer.video === true,
      };
      writeIndex({ ...readIndex(clipIndexFile), [url]: entry }, clipIndexFile);
      return entry;
    })().finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
  }

  async function checkVersion() {
    const [command, ...args] = o.versionCommand;
    const { stdout } = await promisify(execFile)(command, args, { timeout: 60_000 });
    return stdout.trim().split('\n').at(-1);
  }

  /** Says ytmusicapi's version when it changes. Searching failing doesn't stop downloads, so this only logs */
  async function checkSearchVersion() {
    if (!o.searchVersionCommand) return;
    const [command, ...args] = o.searchVersionCommand;
    try {
      const { stdout } = await promisify(execFile)(command, args, { timeout: 60_000 });
      const version = stdout.trim().split('\n').at(-1);
      if (version !== searchVersion) o.log(`ytmusicapi ${version}`);
      searchVersion = version;
    } catch (err) {
      o.log('ytmusicapi didn’t run:', err.message);
    }
  }

  async function update() {
    if (o.updateCommand) {
      const [command, ...args] = o.updateCommand;
      await promisify(execFile)(command, args, { timeout: 5 * 60_000 });
    }
    const version = await checkVersion();
    if (version !== state.version) o.log(`yt-dlp ${version}`);
    setState({ ready: true, version, message: '' });
    await checkSearchVersion();
  }

  return {
    state,
    fetchAudio,
    match,
    search,
    clip,
    sweepClips,
    /** `listener` hears every change to whether yt-dlp is ready */
    onChange: (listener) => (onChange = listener),
    async start() {
      for (const dir of [o.audioDir, o.clipDir]) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.accessSync(dir, fs.constants.W_OK);
        } catch {
          return setState({ ready: false, message: `The music container can’t write to ${dir}` });
        }
      }
      sweepClips();
      sweepTimer = setInterval(() => sweepClips(), CLIP_SWEEP_MS);
      sweepTimer.unref?.();
      // What's there already works straight away; the update only makes it better
      await checkVersion().then(
        (version) => setState({ ready: true, version, message: '' }),
        (err) => setState({ ready: false, message: `yt-dlp didn’t run: ${err.message}` }),
      );
      const updating = () =>
        update().catch((err) => {
          o.log('yt-dlp update failed:', err.message);
          if (!state.ready) setState({ message: `yt-dlp didn’t run: ${err.message}` });
        });
      void updating();
      updateTimer = setInterval(updating, DAY);
      updateTimer.unref?.();
    },
    /** What a YouTube or SoundCloud link is, without downloading it. A playlist gives up to `count` of its songs, at random with `shuffle` */
    lookup: (url, count = 1, shuffle = false) => run({ url, info: true, count, shuffle }),
    /** Songs like a YouTube video, from YouTube Music's mix for it */
    similar: (url) => run({ similar: url }),
    stop() {
      clearInterval(updateTimer);
      clearInterval(sweepTimer);
    },
  };
}
