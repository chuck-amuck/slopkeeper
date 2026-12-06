// The music container: finds songs on YouTube or SoundCloud with yt-dlp and downloads their audio, for the bot to play from the
// shared volume, lists songs like one for Autoplay, and downloads videos for the soundboard to cut sounds from. The bot asks over HTTP, with MUSIC_TOKEN
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createFetcher } from './youtube.mjs';

// What Spotify Soloist left in the volume before Spotify playback was removed. Downloaded songs, in audio/, stay
export const LEFTOVERS = ['bin', 'soloist', 'cache', 'run'];

/** This container's memory and CPU from its cgroup, as `docker stats` counts them, or this process's outside one (as src/perf.ts) */
export function containerUsage(root = '/sys/fs/cgroup') {
  try {
    const file = (name) => fs.readFileSync(`${root}/${name}`, 'utf8');
    const stat = (text, key) => Number(new RegExp(`^${key} (\\d+)$`, 'm').exec(text)?.[1] ?? 0);
    const max = file('memory.max').trim();
    const cpuStat = file('cpu.stat');
    const optional = (fn) => {
      try {
        return fn();
      } catch {
        return null;
      }
    };
    // Seconds some task waited for each resource, as running totals
    const stalled = (name) =>
      optional(() => {
        const total = /^some .*\btotal=(\d+)/m.exec(file(name))?.[1];
        return total === undefined ? null : Number(total) / 1e6;
      });
    return {
      memoryBytes: Math.max(0, Number(file('memory.current')) - stat(file('memory.stat'), 'inactive_file')),
      memoryLimitBytes: max === 'max' ? null : Number(max),
      cpuSeconds: stat(cpuStat, 'usage_usec') / 1e6,
      stallSeconds: { cpu: stalled('cpu.pressure'), memory: stalled('memory.pressure'), io: stalled('io.pressure') },
      cpuPeriods: stat(cpuStat, 'nr_periods'),
      throttledPeriods: stat(cpuStat, 'nr_throttled'),
      oomKills: optional(() => stat(file('memory.events'), 'oom_kill')),
    };
  } catch {
    const { user, system } = process.cpuUsage();
    return { memoryBytes: process.memoryUsage.rss(), memoryLimitBytes: null, cpuSeconds: (user + system) / 1e6 };
  }
}

export function createBridge(options = {}) {
  const env = process.env;
  const o = {
    dataDir: env.DATA_DIR || '/data',
    port: Number(env.PORT || 7700),
    token: env.MUSIC_TOKEN || '',
    cacheBytes: Number(env.MUSIC_CACHE_MB || 1024) * 1024 * 1024,
    // yt-dlp lives in its own Python environment, which the node user can update
    fetchCommand: ['/opt/ytdlp/bin/python', path.join(import.meta.dirname, 'fetch.py')],
    searchCommand: ['/opt/ytdlp/bin/python', path.join(import.meta.dirname, 'search.py')],
    versionCommand: ['/opt/ytdlp/bin/python', '-c', 'import yt_dlp; print(yt_dlp.version.__version__)'],
    searchVersionCommand: ['/opt/ytdlp/bin/python', '-c', 'import importlib.metadata as m; print(m.version("ytmusicapi"))'],
    updateCommand: ['/opt/ytdlp/bin/pip', 'install', '--quiet', '--upgrade', 'yt-dlp[default,deno]', 'ytmusicapi'],
    log: (...args) => console.log(...args),
    ...options,
  };

  const youtube = createFetcher({ ...o, audioDir: o.audioDir ?? path.join(o.dataDir, 'audio'), clipDir: o.clipDir ?? path.join(o.dataDir, 'clips') });
  const status = { youtube: youtube.state };
  const sse = new Set();
  let pingTimer;

  youtube.onChange((state) => {
    status.youtube = { ...state };
    const line = `event: status\ndata: ${JSON.stringify(status)}\n\n`;
    for (const res of sse) res.write(line);
  });

  const authorized = (req) => {
    const given = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${o.token}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const json = (res, code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));

  /** What a search asks, as search.py takes it, or null if it isn't one */
  function searchAsked(body) {
    const id = (value) => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);
    if (typeof body?.search === 'string') {
      const words = body.search.trim().replace(/\s+/g, ' ');
      const limit = body.limit ?? 10;
      if (!words || words.length > 200 || !['song', 'album', 'artist'].includes(body.kind) || !Number.isInteger(limit) || limit < 1 || limit > 10) return null;
      return { search: words, kind: body.kind, limit };
    }
    if (id(body?.album)) return { album: body.album };
    if (id(body?.artist)) return { artist: body.artist };
    return null;
  }

  /** Songs, albums or artists on YouTube Music, or one album or artist in full */
  async function searchRoute(res, body) {
    const asked = searchAsked(body);
    if (!asked) return json(res, 400, { error: 'say what to search for, or which album or artist' });
    if (!youtube.state.ready) return json(res, 503, { error: youtube.state.message || 'yt-dlp isn’t ready' });
    const started = performance.now();
    try {
      const { kept, ...answer } = await youtube.search(asked);
      if (!kept) res.setHeader('server-timing', `search;dur=${(performance.now() - started).toFixed(1)}`);
      // Nothing found is an empty list, so an error is always a failure, for the bot to try elsewhere
      if (answer.error) return json(res, 502, { error: answer.error });
      return json(res, 200, answer);
    } catch (err) {
      o.log('Search failed:', err.message);
      return json(res, 502, { error: err.message });
    }
  }

  const server = http.createServer(async (req, res) => {
    if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
    const route = `${req.method} ${new URL(req.url, 'http://x').pathname}`;
    if (route === 'GET /status') return json(res, 200, status);
    // For the bot's health numbers
    if (route === 'GET /stats') return json(res, 200, { ...containerUsage(o.cgroupDir), ready: youtube.state.ready });
    if (route === 'GET /events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(`event: status\ndata: ${JSON.stringify(status)}\n\n`);
      sse.add(res);
      req.once('close', () => sse.delete(res));
      return;
    }
    if (!['POST /fetch', 'POST /match', 'POST /lookup', 'POST /similar', 'POST /clip', 'POST /search'].includes(route)) return json(res, 404, { error: 'not found' });
    let body;
    try {
      let raw = '';
      for await (const chunk of req) if ((raw += chunk).length > 10_000) throw new Error('too long');
      body = JSON.parse(raw);
    } catch {
      return json(res, 400, { error: 'bad JSON' });
    }
    if (route === 'POST /search') return searchRoute(res, body);
    const song = typeof body?.uri === 'string' && typeof body.title === 'string' && typeof body.artist === 'string' && Number.isFinite(body.durationMs);
    const link = typeof body?.url === 'string' && /^https:\/\//.test(body.url);
    // A song from Spotify is looked up by its name and length; a link is already where it comes from
    if (route === 'POST /fetch' ? !song && !link : route === 'POST /match' ? !song : !link) return json(res, 400, { error: 'say which song or link' });
    if (!youtube.state.ready) return json(res, 503, { error: youtube.state.message || 'yt-dlp isn’t ready' });
    const asked = performance.now();
    try {
      // The album helps tell recordings apart, when the bot knows it
      const album = typeof body.album === 'string' ? body.album.slice(0, 300) : '';
      const spotifySong = { uri: body.uri, title: body.title, artist: body.artist, durationMs: body.durationMs, album };
      const answer =
        route === 'POST /match'
          ? await youtube.match(spotifySong)
          : route === 'POST /lookup'
            ? await youtube.lookup(body.url, Number.isInteger(body.count) ? body.count : 1, body.shuffle === true)
            : route === 'POST /clip'
              ? await youtube.clip(body.url)
              : route === 'POST /similar'
                ? await youtube.similar(body.url)
                : await youtube.fetchAudio(link ? { url: body.url } : spotifySong);
      // How long yt-dlp took, for the bot's timing of a song's start. A song that was here already took none
      if (route === 'POST /fetch' && !answer.kept) res.setHeader('server-timing', `ytdlp;dur=${(performance.now() - asked).toFixed(1)}`);
      if (answer.error) return json(res, answer.missing ? 404 : 502, { error: answer.error });
      return json(res, 200, answer);
    } catch (err) {
      o.log('yt-dlp failed:', err.message);
      return json(res, 502, { error: err.message });
    }
  });

  return {
    status,
    server,
    async start() {
      if (!o.token) throw new Error('MUSIC_TOKEN is required');
      for (const dir of LEFTOVERS) fs.rmSync(path.join(o.dataDir, dir), { recursive: true, force: true });
      await new Promise((resolve) => server.listen(o.port, resolve));
      // Fetch gives up on a response that's quiet for five minutes, and nothing happens while music is stopped
      pingTimer = setInterval(() => {
        for (const res of sse) res.write(': ping\n\n');
      }, 15_000);
      pingTimer.unref?.();
      await youtube.start();
    },
    async stop() {
      clearInterval(pingTimer);
      youtube.stop();
      for (const res of sse) res.end();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (import.meta.main) {
  const bridge = createBridge();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void bridge.stop().then(() => process.exit(0)));
  bridge.start().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
