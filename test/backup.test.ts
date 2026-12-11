import './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { backUp, copyAside } from '../src/backup.ts';
import { config } from '../src/config.ts';
import { db, setKv } from '../src/db.ts';

const dir = path.join(process.env.DATA_DIR!, 'backups');
const day = (n: number) => new Date(Date.UTC(2026, 10, n));

test('a backup is a working copy of the database, without the health numbers', async () => {
  setKv('marker', 'kept');
  db.prepare("INSERT INTO perf_minutes (at, span, name, labels, count, sum, max) VALUES (1, 1, 'heap_used_bytes', '{}', 1, 1, 1)").run();
  db.prepare("INSERT INTO perf_slow (at, what, seconds, steps, detail) VALUES (1, 'Speech', 5, '[]', '{}')").run();
  await backUp(day(1));
  const copy = new DatabaseSync(path.join(dir, 'bot-2026-11-01.db'), { readOnly: true });
  assert.deepEqual({ ...copy.prepare(`SELECT value FROM kv WHERE key = 'marker'`).get() }, { value: 'kept' });
  assert.deepEqual({ ...copy.prepare('SELECT (SELECT COUNT(*) FROM perf_minutes) + (SELECT COUNT(*) FROM perf_slow) AS n').get() }, { n: 0 });
  copy.close();
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM perf_minutes').get() as { n: number }).n, 1, 'the database keeps them');
});

test('runs once a day and keeps the last 7', async () => {
  await backUp(day(1));
  for (let n = 2; n <= 10; n++) await backUp(day(n));
  const files = readdirSync(dir).sort();
  assert.equal(files.length, 7);
  assert.equal(files[0], 'bot-2026-11-04.db');
  assert.equal(files.at(-1), 'bot-2026-11-10.db');
});

test('a copy that can’t be made leaves no backup, and says so', async () => {
  // A folder where the copy should go stops it
  const blocked = path.join(dir, 'bot-2026-11-21.db.partial');
  mkdirSync(path.join(blocked, 'inside'), { recursive: true });
  try {
    await assert.rejects(backUp(day(21)));
  } finally {
    rmSync(blocked, { recursive: true, force: true });
  }
  assert.ok(!readdirSync(dir).includes('bot-2026-11-21.db'));
});

test('a copy that fails in its worker says so', async () => {
  const to = path.join(dir, 'worker-fails.db');
  await assert.rejects(copyAside(to, path.join(dir, 'no-such.db')));
});

test('backups for two days asked for at once are both made', async () => {
  await Promise.all([backUp(day(25)), backUp(day(26))]);
  const files = readdirSync(dir);
  assert.ok(files.includes('bot-2026-11-25.db') && files.includes('bot-2026-11-26.db'));
});

test('with a backup folder, a full backup holds the database, sounds and photos', async (t) => {
  const full = path.join(mkdtempSync(path.join(tmpdir(), 'full-')), 'backups');
  const out = mkdtempSync(path.join(tmpdir(), 'restored-'));
  t.after(() => {
    config.backupDir = null;
    for (const d of [path.dirname(full), out]) rmSync(d, { recursive: true, force: true });
  });
  const sounds = path.join(process.env.DATA_DIR!, 'sounds', '1');
  mkdirSync(sounds, { recursive: true });
  writeFileSync(path.join(sounds, 'horn.ogg'), 'toot');

  // The day's copy was made before the folder was set up
  await backUp(day(26));
  config.backupDir = full;
  await backUp(day(26));
  assert.deepEqual(readdirSync(full), ['slopkeeper-2026-11-26.tar.gz']);
  execFileSync('tar', ['-xzf', path.join(full, 'slopkeeper-2026-11-26.tar.gz'), '-C', out]);
  assert.equal(readFileSync(path.join(out, 'sounds', '1', 'horn.ogg'), 'utf8'), 'toot');
  const copy = new DatabaseSync(path.join(out, 'backups', 'bot-2026-11-26.db'), { readOnly: true });
  assert.deepEqual({ ...copy.prepare(`SELECT value FROM kv WHERE key = 'marker'`).get() }, { value: 'kept' });
  copy.close();

  for (let n = 1; n <= 15; n++) writeFileSync(path.join(full, `slopkeeper-2026-10-${10 + n}.tar.gz`), '');
  writeFileSync(path.join(full, 'mine.txt'), '');
  await backUp(day(27));
  const files = readdirSync(full).sort();
  assert.equal(files.length, 15, '14 backups, and a file that isn’t one');
  assert.ok(files.includes('slopkeeper-2026-11-27.tar.gz') && files.includes('mine.txt'));

  // A folder tar can't write to: nothing's left behind, and the next check makes it
  config.backupDir = path.join(full, 'mine.txt');
  await assert.rejects(backUp(day(28)));
  config.backupDir = full;
  await backUp(day(28));
  assert.ok(readdirSync(full).includes('slopkeeper-2026-11-28.tar.gz'));
  assert.deepEqual(readdirSync(full).filter((f) => f.endsWith('.partial')), []);
});
