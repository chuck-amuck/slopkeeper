import { parentPort } from 'node:worker_threads';
import OpusScript from 'opusscript';
import { frameDb } from './talkLevel.ts';

// Decodes people's audio for TalkDecoder (talkDecoder.ts), one decoder per person, and sends back only how loud each
// frame is. A packet can break opusscript's memory without an error, which shows up later as a RuntimeError from
// WebAssembly; nothing here recovers from that, so the worker stops and TalkDecoder starts a fresh one

type Message =
  | { type: 'open'; id: number }
  | { type: 'close'; id: number }
  | { type: 'flush'; id: number }
  | { type: 'packet'; id: number; packet: Uint8Array };

const decoders = new Map<number, OpusScript>();

function handle(m: Message) {
  if (m.type === 'open') decoders.set(m.id, new OpusScript(48_000, 2));
  else if (m.type === 'close') {
    decoders.get(m.id)?.delete();
    decoders.delete(m.id);
  } else if (m.type === 'flush') parentPort!.postMessage({ flushed: m.id });
  else {
    const decoder = decoders.get(m.id);
    if (!decoder) return;
    let pcm: Buffer;
    try {
      pcm = decoder.decode(Buffer.from(m.packet.buffer, m.packet.byteOffset, m.packet.byteLength));
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) throw err;
      // A packet that doesn't decode is skipped, as Discord's own clients would
      return;
    }
    parentPort!.postMessage({ id: m.id, db: frameDb(pcm) });
  }
}

parentPort!.on('message', (m: Message) => {
  try {
    handle(m);
  } catch (err) {
    // Says whose decoder it broke on, which TalkDecoder puts a name to for the log
    if (err instanceof WebAssembly.RuntimeError) throw new Error(`${err.message} [decoder ${m.id}]`, { cause: err });
    throw err;
  }
});
