import { Worker } from 'node:worker_threads';

/** How often in a minute the decoder can break before measuring gives up until the minute is out */
const MAX_BREAKS_PER_MINUTE = 5;

/** One person's audio being decoded: packets go in, and each frame's loudness comes back to `onDb` */
export interface Decoding {
  decode(packet: Buffer): void;
  close(): void;
}

interface Listener {
  onDb: (db: number) => void;
  onBroken: () => void;
}

/** How many closed decodings keep their name, as a decoder can break just as it's closed */
const NAMES_KEPT = 20;

/**
 * Decodes people's audio in a worker thread, only to measure how loud each frame is. The worker has its own copy of
 * opusscript: a packet it chokes on can break that copy's memory, and when the bot shared one copy with what it plays,
 * that silenced everything until a restart. Now a broken worker is let go, whoever was being measured stops, and the
 * next measuring starts a fresh one
 */
export class TalkDecoder {
  private worker?: Worker;
  private nextId = 1;
  private readonly listeners = new Map<number, Listener>();
  private readonly flushes = new Map<number, () => void>();
  /** Whose audio each decoding is, only to say in the log whose it broke on */
  private readonly names = new Map<number, string>();
  private breaks: number[] = [];
  private readonly script: URL;

  /** `script` is the worker's, for tests */
  constructor(script = new URL('./talkDecoderWorker.ts', import.meta.url)) {
    this.script = script;
  }

  /**
   * Starts decoding one person's audio, or returns null while the decoder keeps breaking. `who` names them in the log
   * if the decoder breaks
   */
  open(onDb: (db: number) => void, onBroken: () => void, who = 'someone'): Decoding | null {
    const worker = this.worker ?? this.start();
    if (!worker) return null;
    const id = this.nextId++;
    this.listeners.set(id, { onDb, onBroken });
    this.names.set(id, who);
    for (const old of this.names.keys()) {
      if (this.names.size - this.listeners.size <= NAMES_KEPT) break;
      if (!this.listeners.has(old)) this.names.delete(old);
    }
    this.holdOpen();
    worker.postMessage({ type: 'open', id });
    let closed = false;
    return {
      decode: (packet) => {
        if (!closed && this.worker === worker) worker.postMessage({ type: 'packet', id, packet });
      },
      close: () => {
        if (closed) return;
        closed = true;
        this.listeners.delete(id);
        this.holdOpen();
        if (this.worker === worker) worker.postMessage({ type: 'close', id });
      },
    };
  }

  /** Settles once every packet sent so far has been measured, for tests */
  flush(): Promise<void> {
    const worker = this.worker;
    if (!worker) return Promise.resolve();
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.flushes.set(id, resolve);
      this.holdOpen();
      worker.postMessage({ type: 'flush', id });
    });
  }

  /** Stops the worker, and with it everyone's measuring */
  stop() {
    const worker = this.worker;
    if (worker) this.broken(worker);
  }

  private start(): Worker | null {
    const now = Date.now();
    this.breaks = this.breaks.filter((at) => now - at < 60_000);
    if (this.breaks.length >= MAX_BREAKS_PER_MINUTE) return null;
    const worker = new Worker(this.script);
    worker.unref();
    worker.on('message', (m: { id: number; db: number } | { flushed: number }) => {
      if (this.worker !== worker) return;
      if ('flushed' in m) {
        this.flushes.get(m.flushed)?.();
        this.flushes.delete(m.flushed);
        this.holdOpen();
      } else this.listeners.get(m.id)?.onDb(m.db);
    });
    const failed = (why: string) => {
      if (this.worker !== worker) return;
      // The packet that broke it may have come earlier, from anyone measured since this worker started, so this says
      // only where it showed: over a few breaks, the same name is a lead
      const on = /^(.*) \[decoder (\d+)\]$/s.exec(why);
      const where = on ? ` on ${this.names.get(Number(on[2])) ?? 'someone'}’s audio` : '';
      const others = [...this.listeners.keys()].filter((id) => id !== Number(on?.[2])).map((id) => this.names.get(id));
      console.error(
        `Talk measuring broke (${on ? on[1] : why})${where}${others.length ? `, while also measuring ${others.join(', ')}` : ''}, so it starts over with a fresh decoder`,
      );
      this.breaks.push(Date.now());
      this.broken(worker);
    };
    worker.on('error', (err) => failed(err.message));
    worker.on('exit', (code) => failed(`its worker stopped with code ${code}`));
    this.worker = worker;
    return worker;
  }

  /** Lets go of a worker, telling everyone it was measuring */
  private broken(worker: Worker) {
    if (this.worker !== worker) return;
    this.worker = undefined;
    const listeners = [...this.listeners.values()];
    this.listeners.clear();
    this.names.clear();
    for (const resolve of this.flushes.values()) resolve();
    this.flushes.clear();
    void worker.terminate();
    for (const { onBroken } of listeners) onBroken();
  }

  /** The worker keeps the process running only while it has something to answer, so tests and shutdown aren't held up */
  private holdOpen() {
    if (this.listeners.size || this.flushes.size) this.worker?.ref();
    else this.worker?.unref();
  }
}
