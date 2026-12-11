import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { config } from './config.ts';
import { DB_FILE } from './db.ts';
import type { Feature } from './types.ts';
import { every } from './schedule.ts';

const run = promisify(execFile);

const KEEP = 7;
const KEEP_FULL = 14;
const CHECK_EVERY = 6 * 3_600_000;

/** How the bot did lately, which is many times the size of everything else and not worth getting back */
const NOT_KEPT = ['perf_minutes', 'perf_slow'];

/** Runs the copy in a worker thread, settling once it's done */
export function copyAside(to: string, from = DB_FILE) {
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL('./backupCopy.ts', import.meta.url), { workerData: { from, to, notKept: NOT_KEPT } });
    worker.once('error', reject);
    worker.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`the backup copy stopped with code ${code}`))));
  });
}

let queue: Promise<void> = Promise.resolve();

/**
 * Copies the database to backups/bot-<date>.db once a day, keeping the last week. Health numbers are left out. With
 * BACKUP_DIR set, that day's copy then goes there too, with the sounds and profile photos
 */
export function backUp(date = new Date()): Promise<void> {
  // One at a time: a check while a copy is still going waits for it, then finds that day's copy made
  const job = queue.then(() => copyOnce(date));
  queue = job.catch(() => {});
  return job;
}

async function copyOnce(date: Date) {
  const dir = path.join(config.dataDir, 'backups');
  mkdirSync(dir, { recursive: true });
  const day = date.toISOString().slice(0, 10);
  const name = `bot-${day}.db`;
  await make(path.join(dir, name), copyAside);
  prune(dir, /^bot-.*\.db$/, KEEP);
  if (!config.backupDir) return;
  mkdirSync(config.backupDir, { recursive: true });
  const kept = [`backups/${name}`, 'sounds', 'profile-photos'].filter((f) => existsSync(path.join(config.dataDir, f)));
  await make(path.join(config.backupDir, `slopkeeper-${day}.tar.gz`), (to) => pack(to, kept));
  prune(config.backupDir, /^slopkeeper-.*\.tar\.gz$/, KEEP_FULL);
}

/** Writes a file once, under another name until it's whole, so a failed one can't pass for a backup */
async function make(file: string, write: (to: string) => Promise<unknown>) {
  if (existsSync(file)) return;
  const partial = `${file}.partial`;
  rmSync(partial, { force: true });
  try {
    await write(partial);
    renameSync(partial, file);
  } finally {
    rmSync(partial, { force: true });
  }
}

/** Packs up files from the data folder */
async function pack(to: string, files: string[]) {
  try {
    // Stopped if the folder it's written to stops answering, or no more backups would be made
    await run('tar', ['-czf', to, '-C', config.dataDir, ...files], { timeout: 10 * 60_000, killSignal: 'SIGKILL' });
  } catch (err) {
    // 1 is a sound that changed or went while it was read, and the rest is fine
    if ((err as { code?: unknown }).code !== 1) throw err;
  }
}

/** Keeps the newest `keep` of the files whose names match; the dates in the names sort them */
function prune(dir: string, names: RegExp, keep: number) {
  const old = readdirSync(dir)
    .filter((f) => names.test(f))
    .sort()
    .reverse()
    .slice(keep);
  for (const f of old) rmSync(path.join(dir, f));
}

export const backups: Feature = {
  setup() {
    every('Database backup', CHECK_EVERY, backUp, { now: true });
  },
};
