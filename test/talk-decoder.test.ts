import './helpers.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import OpusScript from 'opusscript';
import { restartIfAudioBroke } from '../src/features/voiceAudio.ts';
import { TalkDecoder } from '../src/talkDecoder.ts';

/** 20 ms frames of a tone `db` under full scale, as Discord would send them from someone's microphone */
function frames(encoder: OpusScript, db: number, count: number) {
  const amplitude = 32767 * Math.SQRT2 * 10 ** (db / 20);
  return Array.from({ length: count }, (_, f) => {
    const pcm = Buffer.alloc(960 * 4);
    for (let i = 0; i < 960; i++) {
      const v = Math.round(amplitude * Math.sin(((f * 960 + i) * 2 * Math.PI * 220) / 48_000));
      pcm.writeInt16LE(v, i * 4);
      pcm.writeInt16LE(v, i * 4 + 2);
    }
    return encoder.encode(pcm, 960);
  });
}

// Two packets that, decoded one after the other, break opusscript's memory without an error: the next decoder or
// encoder made in that copy fails with "memory access out of bounds", as it did in a call (found by fuzzing)
const BREAKING = [
  'cd5356a9a7696e664e780e85de3483fab1f2e70d44e0d1e7b800648c381f11228108f2c89a7908b4bc1447982d7a3483f87b60543151fa950703fcb7986b65347c5112c20b975d2a300ac20148c28f7018ecc5f33a4668d047019932d4330ac0b591de',
  '5973fa3094fb909aa3822d',
].map((hex) => Buffer.from(hex, 'hex'));

test('each frame comes back as how loud it is, and a packet that doesn’t decode is skipped', async (t) => {
  const decoder = new TalkDecoder();
  const encoder = new OpusScript(48_000, 2, OpusScript.Application.VOIP);
  t.after(() => (decoder.stop(), encoder.delete()));
  const heard: number[] = [];
  const decoding = decoder.open((db) => heard.push(db), () => assert.fail('it didn’t break'))!;
  for (const packet of frames(encoder, -20, 10)) decoding.decode(packet);
  // A code 3 packet without its frame count
  decoding.decode(Buffer.from([0x03]));
  for (const packet of frames(encoder, -60, 10)) decoding.decode(packet);
  await decoder.flush();
  assert.equal(heard.length, 20);
  assert.ok(Math.abs(heard[9] - -20) < 2, `${heard[9]} dB for a -20 dB tone`);
  assert.ok(Math.abs(heard[19] - -60) < 2, `${heard[19]} dB for a -60 dB tone`);
  decoding.close();
});

test('packets that break opusscript break only the worker: the bot can still play, and measuring starts over', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const decoder = new TalkDecoder();
  t.after(() => decoder.stop());
  const encoder = new OpusScript(48_000, 2, OpusScript.Application.VOIP);
  t.after(() => encoder.delete());

  const breaking = decoder.open(() => {}, () => {}, 'Ann (1)')!;
  const { promise: othersStopped, resolve } = Promise.withResolvers<void>();
  decoder.open(() => {}, resolve, 'Bob (2)');
  for (const packet of BREAKING) breaking.decode(packet);
  // It shows as Ann's decoder is let go
  breaking.close();
  await othersStopped;
  assert.equal(
    errors.mock.calls[0].arguments[0],
    'Talk measuring broke (memory access out of bounds) on Ann (1)’s audio, while also measuring Bob (2), so it starts over with a fresh decoder',
  );

  // Here, where the bot plays from, opusscript still works
  assert.equal(frames(encoder, -20, 3).length, 3);
  new OpusScript(48_000, 2).delete();

  const heard: number[] = [];
  const fresh = decoder.open((db) => heard.push(db), () => assert.fail('the fresh one didn’t break'))!;
  for (const packet of frames(encoder, -20, 5)) fresh.decode(packet);
  await decoder.flush();
  assert.equal(heard.length, 5);
  fresh.close();
});

test('a decoder that keeps breaking is given up on for the rest of the minute', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const decoder = new TalkDecoder(new URL('data:text/javascript,throw new Error("broken")'));
  t.after(() => decoder.stop());
  const breakOnce = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    assert.ok(decoder.open(() => {}, resolve));
    return promise;
  };
  for (let i = 0; i < 5; i++) await breakOnce();
  assert.equal(decoder.open(() => {}, () => {}), null);
  t.mock.timers.tick(60_000);
  await breakOnce();
});

test('when the audio encoder itself breaks, the bot restarts, once; other errors leave it alone', (t) => {
  t.mock.method(console, 'error', () => {});
  const kill = t.mock.method(process, 'kill', () => true);
  assert.equal(restartIfAudioBroke(new Error('ffmpeg stopped')), false);
  assert.equal(kill.mock.callCount(), 0);
  // As the audio player passes it on: an AudioPlayerError named after the WebAssembly error
  const playerError = Object.assign(new Error('memory access out of bounds'), { name: 'RuntimeError' });
  assert.equal(restartIfAudioBroke(playerError), true);
  assert.deepEqual(kill.mock.calls[0].arguments, [process.pid, 'SIGTERM']);
  assert.equal(restartIfAudioBroke(new WebAssembly.RuntimeError('memory access out of bounds')), true);
  assert.equal(kill.mock.callCount(), 1, 'only once');
});
