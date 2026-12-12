import './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { forgetDecoded, Mixer } from '../src/mixer.ts';
import * as perf from '../src/perf.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const dir = mkdtempSync(path.join(process.env.DATA_DIR!, 'mixer-'));

function tone(name: string, frequency: number, seconds: number) {
  const file = path.join(dir, name);
  if (hasFfmpeg) execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${seconds}`, file]);
  return file;
}

/** Peak level of each 20 ms frame the mixer produces */
function record(mixer: Mixer) {
  const peaks: number[] = [];
  mixer.on('data', (frame: Buffer) => {
    let peak = 0;
    for (let s = 0; s < frame.length; s += 2) peak = Math.max(peak, Math.abs(frame.readInt16LE(s)));
    peaks.push(peak);
  });
  return { peaks, done: new Promise((resolve) => mixer.once('end', resolve)) };
}

test('spamming a sound restarts it with no gap, and doesn’t stack', { skip: !hasFfmpeg }, async () => {
  const a = tone('a.wav', 440, 1);
  const mixer = new Mixer(0.5, 12);
  const { peaks, done } = record(mixer);
  mixer.add(a);
  await sleep(300);
  for (let n = 0; n < 6; n++) {
    mixer.add(a);
    await sleep(15);
  }
  await done;

  const start = peaks.findIndex((p) => p > 0);
  const end = peaks.findLastIndex((p) => p > 0);
  const level = Math.max(...peaks.slice(start + 2, start + 12));
  const heard = peaks.slice(start, end + 1);
  assert.equal(heard.filter((p) => p < level / 2).length, 0, 'no quiet frames');
  assert.ok(heard.length * 20 > 1250, `restarted rather than finishing at 1 s (${heard.length * 20} ms)`);
  // The crossfade between two copies is never louder than one copy, however many restarts land
  assert.equal(heard.filter((p) => p > level * 1.2).length, 0, 'copies never stack');
});

test('a sound played to the end plays from memory next time, until its file changes', { skip: !hasFfmpeg }, async () => {
  forgetDecoded();
  const file = tone('kept.wav', 440, 0.5);
  // A whole second, which setting it again gives exactly
  const when = new Date(Math.floor(Date.now() / 1000) * 1000);
  utimesSync(file, when, when);
  const playOnce = async (options = {}) => {
    const mixer = new Mixer(0.5, 12);
    const played = record(mixer);
    let byItself: boolean | undefined;
    mixer.add(file, 1, (b) => (byItself = b), options);
    await played.done;
    return { peaks: played.peaks, byItself };
  };
  const first = await playOnce();
  // Junk of the same size, marked as unchanged: ffmpeg couldn't play it, so what plays is what was kept
  const { size, mtime } = statSync(file);
  writeFileSync(file, Buffer.alloc(size, 7));
  utimesSync(file, mtime, mtime);
  const again = await playOnce();
  assert.deepEqual(again.peaks, first.peaks);
  assert.equal(again.byItself, true, 'says it played to the end, like ffmpeg');
  // A resume or a loop isn't taken from memory
  assert.equal((await playOnce({ startMs: 100 })).peaks.filter((p) => p > 0).length, 0);
  // A changed file is decoded afresh
  const later = new Date(mtime.getTime() + 60_000);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', file]);
  utimesSync(file, later, later);
  const changed = await playOnce();
  assert.ok(Math.abs(changed.peaks.filter((p) => p > 0).length - 15) <= 1, `${changed.peaks.filter((p) => p > 0).length} frames`);
});

test('a sound stopped partway isn’t kept', { skip: !hasFfmpeg }, async () => {
  forgetDecoded();
  const file = tone('cut.wav', 440, 1);
  const when = new Date(Math.floor(Date.now() / 1000) * 1000);
  utimesSync(file, when, when);
  const mixer = new Mixer(0.5, 12);
  const played = record(mixer);
  const stop = mixer.add(file);
  await sleep(200);
  stop();
  await played.done;
  const { size, mtime } = statSync(file);
  writeFileSync(file, Buffer.alloc(size, 7));
  utimesSync(file, mtime, mtime);
  const second = new Mixer(0.5, 12);
  const again = record(second);
  let failed: boolean | undefined;
  second.add(file, 1, (_, f) => (failed = f));
  await again.done;
  assert.equal(failed, true, 'went to ffmpeg, which couldn’t play the junk');
});

test('different sounds layer', { skip: !hasFfmpeg }, async () => {
  const b = tone('b.wav', 440, 0.6);
  const c = tone('c.wav', 660, 0.6);
  const alone = new Mixer(0.5, 12);
  const first = record(alone);
  alone.add(b);
  await first.done;

  const mixer = new Mixer(0.5, 12);
  const both = record(mixer);
  mixer.add(b);
  mixer.add(c);
  await both.done;
  assert.ok(Math.max(...both.peaks) > Math.max(...first.peaks) * 1.5, 'louder than one tone');
});

test('a clip shorter than the start buffer plays in full', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 12);
  const { peaks, done } = record(mixer);
  mixer.add(tone('short.wav', 440, 0.04));
  await done;
  assert.equal(peaks.filter((p) => p > 0).length, 2);
});

test('a sound can start partway in, and says whether it ended by itself or was stopped', { skip: !hasFfmpeg }, async () => {
  const whole = tone('start.wav', 440, 1);
  const heard = async (startMs?: number) => {
    const mixer = new Mixer(0.5, 12);
    const { peaks, done } = record(mixer);
    let byItself: boolean | undefined;
    mixer.add(whole, 1, (b) => (byItself = b), { startMs });
    await done;
    return { frames: peaks.filter((p) => p > 0).length, byItself };
  };
  const full = await heard();
  const late = await heard(700);
  assert.deepEqual([full.frames, full.byItself], [50, true]);
  assert.ok(late.frames >= 13 && late.frames <= 17, `started 0.7 s in, so about 15 frames, got ${late.frames}`);
  const mixer = new Mixer(0.5, 12);
  const { done } = record(mixer);
  let stopped: boolean | undefined;
  const stop = mixer.add(whole, 1, (b) => (stopped = b));
  await sleep(100);
  stop();
  await done;
  assert.equal(stopped, false);
});

test('a layered loop starts a fresh copy exactly every so often, over the ones still playing, until stopped', { skip: !hasFfmpeg }, async () => {
  // One second of tone, started again every 400 ms: a whole number of cycles, so the copies add up in step
  const beep = tone('layer.wav', 440, 1);
  const mixer = new Mixer(0.5, 12);
  const { peaks, done } = record(mixer);
  let ended: boolean | undefined;
  const stop = mixer.add(beep, 1, (b) => (ended = b), { loop: true, everyMs: 400 });
  try {
    await sleep(1500);
    const one = peaks[5];
    const ratio = (frame: number) => Math.round((peaks[frame] / one) * 10) / 10;
    assert.deepEqual([ratio(19), ratio(20), ratio(39), ratio(40), ratio(45)], [1, 2, 2, 3, 3], `copies start on frames 20 and 40, got ${peaks.slice(15, 45).join(' ')}`);
    // From one second on, the first copy has ended, so three play at a time
    assert.equal(ratio(65), 3);
  } finally {
    stop();
  }
  await done;
  assert.equal(ended, false);
});

test('a layered loop keeps at most 8 copies, fading the oldest out', { skip: !hasFfmpeg }, async () => {
  // 500 Hz is exactly 10 cycles a frame, so copies a whole number of frames apart add up in step
  const beep = tone('layer-many.wav', 500, 1);
  const mixer = new Mixer(0.1, 12);
  const { peaks, done } = record(mixer);
  mixer.add(beep, 1, undefined, { loop: true, everyMs: 20 });
  try {
    await sleep(800);
    const one = peaks[0];
    const most = Math.max(...peaks);
    // Eight, plus the oldest fading out over the frame the next one starts in
    assert.ok(most / one > 7.5 && most / one < 9.1, `eight copies at most, got ${(most / one).toFixed(2)}`);
  } finally {
    mixer.stopLoops();
  }
  await done;
});

test('a sound’s gain scales only that sound', { skip: !hasFfmpeg }, async () => {
  const level = async (gain: number) => {
    const mixer = new Mixer(0.5, 12);
    const { peaks, done } = record(mixer);
    mixer.add(tone('gain.wav', 440, 0.3), gain);
    await done;
    return Math.max(...peaks);
  };
  const normal = await level(1);
  assert.ok(Math.abs((await level(0.5)) / normal - 0.5) < 0.02);
  assert.ok(Math.abs((await level(1.5)) / normal - 1.5) < 0.02);
});

test('stopping ends playback', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 12);
  const { peaks, done } = record(mixer);
  mixer.add(tone('long.wav', 440, 5));
  await sleep(200);
  mixer.stopAll();
  await done;
  assert.ok(peaks.length < 40);
});

test('stopping all but the music leaves the music playing', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 12);
  const { done } = record(mixer);
  const ended: string[] = [];
  mixer.add(tone('song.wav', 440, 0.6), 1, (byItself) => ended.push(`music ${byItself ? 'played out' : 'stopped'}`), { group: 'music' });
  mixer.add(tone('honk.wav', 550, 5), 1, (byItself) => ended.push(`sound ${byItself ? 'played out' : 'stopped'}`));
  await sleep(100);
  mixer.stopAllBut('music');
  await done;
  assert.deepEqual(ended, ['sound stopped', 'music played out']);
});

test('says when a sound is over, however it ended', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 2);
  const { done } = record(mixer);
  const ended: string[] = [];
  mixer.add(tone('e1.wav', 440, 0.2), 1, () => ended.push('played out'));
  mixer.add(tone('e2.wav', 550, 5), 1, () => ended.push('dropped'));
  await sleep(50);
  mixer.add(tone('e3.wav', 660, 0.2), 1, () => ended.push('never'));
  mixer.add(tone('e4.wav', 770, 5), 1, () => ended.push('stopped'));
  await sleep(100);
  mixer.stopAll();
  await done;
  assert.equal(new Set(ended).size, ended.length, 'each one only says so once');
  assert.ok(ended.includes('stopped'));
  assert.ok(ended.includes('dropped'));
});

test('a file ffmpeg can’t play says it failed, rather than that it played to the end', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 4);
  const { done } = record(mixer);
  const ended: [string, boolean, boolean | undefined][] = [];
  const broken = path.join(dir, 'broken.mp3');
  writeFileSync(broken, 'not audio at all');
  mixer.add(path.join(dir, 'gone.wav'), 1, (byItself, failed) => ended.push(['gone', byItself, failed]));
  mixer.add(broken, 1, (byItself, failed) => ended.push(['broken', byItself, failed]));
  mixer.add(tone('fine.wav', 440, 0.2), 1, (byItself, failed) => ended.push(['fine', byItself, failed]));
  const errors: unknown[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    await done;
  } finally {
    console.error = realError;
  }
  assert.deepEqual(ended.sort(), [['broken', false, true], ['fine', true, false], ['gone', false, true]]);
  assert.equal(errors.length, 2, 'each failure is logged');
});

test('a loop keeps going past the sound’s length, without a gap, until stopped', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 12);
  const { peaks, done } = record(mixer);
  let ended = false;
  mixer.add(tone('loop.wav', 440, 0.3), 1, () => (ended = true), { loop: true });
  await sleep(1300);
  assert.equal(ended, false);
  assert.ok(peaks.length > 50, 'still going after four times its length');
  assert.ok(peaks.slice(0, -2).every((p) => p > 1000), 'no quiet frames where it wraps around');
  mixer.stopLoops();
  await done;
  assert.equal(ended, true);
});

test('clicking the looping sound plays a second copy rather than restarting the loop', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 12);
  const { done } = record(mixer);
  const file = tone('loop3.wav', 440, 0.3);
  const ended: string[] = [];
  mixer.add(file, 1, () => ended.push('loop'), { loop: true });
  await sleep(100);
  mixer.add(file, 1, () => ended.push('click'));
  await sleep(600);
  assert.deepEqual(ended, ['click']);
  mixer.stopAll();
  await done;
});

test('clicking the looping sound plays a second copy, and the cap never drops the loop', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 2);
  const { peaks, done } = record(mixer);
  const file = tone('loop2.wav', 440, 0.3);
  const ended: string[] = [];
  mixer.add(file, 1, () => ended.push('loop'), { loop: true });
  await sleep(100);
  mixer.add(file, 1, () => ended.push('click'));
  mixer.add(tone('other.wav', 660, 0.2), 1, () => ended.push('other'));
  await sleep(700);
  assert.deepEqual(ended.sort(), ['click', 'other'], 'the loop outlived both, and the cap dropped the click instead');
  mixer.stopAll();
  await done;
  assert.ok(peaks.length > 30);
});

test('a lasting sound is never pushed out by newer ones, and can be stopped by itself', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(1, 2);
  const { done } = record(mixer);
  let songEnded = false;
  const stopSong = mixer.add(tone('song.wav', 330, 3), 1, () => (songEnded = true), { group: 'music', lasting: true });
  for (const [n, f] of [[1, 500], [2, 600], [3, 700]] as const) mixer.add(tone(`click${n}.wav`, f, 2), 1);
  await sleep(200);
  assert.equal(songEnded, false, 'sounds past the cap drop each other, not the song');
  stopSong();
  assert.equal(songEnded, true);
  mixer.stopAll();
  await done;
});

test('a group’s volume changes what’s already playing, and only that group', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 12);
  const { peaks, done } = record(mixer);
  mixer.add(tone('group-sound.wav', 440, 1.2));
  await sleep(300);
  const before = Math.max(...peaks.slice(-5));
  mixer.setGroupGain('sound', 0.5);
  await sleep(300);
  const after = Math.max(...peaks.slice(-5));
  assert.ok(Math.abs(after / before - 0.5) < 0.05, `halved, got ${after / before}`);
  mixer.stopAll();
  await done;

  const speech = new Mixer(0.5, 12);
  speech.setGroupGain('sound', 0);
  const spoken = record(speech);
  speech.add(tone('group-speech.wav', 440, 0.3), 1, undefined, { group: 'speech' });
  await spoken.done;
  assert.ok(Math.max(...spoken.peaks) > 1000, 'speech isn’t changed by the soundboard volume');
});

/** A file at one steady level, like music that never gets quieter or louder */
function steady(name: string, level: number, seconds: number) {
  const file = path.join(dir, name);
  if (hasFfmpeg) execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc=${level}/32768:s=48000:c=stereo:d=${seconds}`, '-c:a', 'pcm_s16le', file]);
  return file;
}
const near = (peak: number | undefined, level: number) => peak !== undefined && Math.abs(peak - level) <= 2;

test('music drops under speech and comes back up after', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(1, 12);
  const { peaks, done } = record(mixer);
  const stop = mixer.add(steady('duck-music.wav', 1000, 3), 1, undefined, { group: 'music', lasting: true });
  await sleep(300);
  assert.ok(near(peaks.at(-1), 1000), `music at full level, got ${peaks.at(-1)}`);
  mixer.setGroupGain('speech', 0);
  mixer.add(tone('duck-line.wav', 440, 0.6), 1, undefined, { group: 'speech' });
  await sleep(500);
  assert.ok(near(peaks.at(-1), 300), `down to 30% while the line is spoken, got ${peaks.at(-1)}`);
  await sleep(700);
  assert.ok(near(peaks.at(-1), 1000), `back up once it’s said, got ${peaks.at(-1)}`);
  stop();
  await done;
});

test('a long file can play just a part of itself, and ends at the end of that part', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(1, 12);
  const { peaks, done } = record(mixer);
  let ended: boolean | undefined;
  mixer.add(steady('part-of.wav', 1000, 3), 1, (byItself) => (ended = byItself), { group: 'music', lasting: true, startMs: 1000, endMs: 1600 });
  await done;
  const heard = peaks.filter((p) => near(p, 1000)).length;
  // 600 ms is 30 frames, give or take the one each end fades over
  assert.ok(heard >= 28 && heard <= 31, `about 600 ms of it, got ${heard} frames`);
  assert.equal(ended, true, 'it ends by itself, as a song does, so the next one plays');
});

test('sounds piling up are held under full scale instead of clipping, and the mix comes back up after', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(1, 12);
  const { peaks, done } = record(mixer);
  mixer.add(steady('limit-under.wav', 10000, 1.5));
  for (let n = 0; n < 3; n++) mixer.add(steady(`limit-loud-${n}.wav`, 20000, 0.4));
  await done;
  const ceiling = Math.round(32767 * 10 ** (-1 / 20));
  assert.ok(Math.max(...peaks) <= ceiling + 1, `never over the ceiling, got ${Math.max(...peaks)}`);
  assert.ok(peaks.some((p) => near(p, ceiling)), 'held at the ceiling while they pile up');
  // Back to as it was over a few frames, not in one jump
  const after = peaks.findLastIndex((p) => near(p, ceiling)) + 1;
  assert.ok(peaks.slice(after, after + 15).some((p) => p > 4500 && p < 9800), `eases back up, got ${peaks.slice(after, after + 15).join(' ')}`);
  assert.ok(near(peaks.at(-2), 10000), `back to full once they end, got ${peaks.at(-2)}`);
});

test('a mix under full scale plays exactly as it is', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(1, 12);
  const { peaks, done } = record(mixer);
  mixer.add(steady('limit-loud-alone.wav', 29000, 0.4));
  await done;
  assert.equal(Math.max(...peaks), 29000);
  assert.ok(peaks.slice(1, -1).every((p) => p === 29000), 'untouched');
});

test('music drops while people in the call talk, and comes back up more slowly after', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(1, 12);
  const { peaks, done } = record(mixer);
  const stop = mixer.add(steady('people-music.wav', 1000, 3), 1, undefined, { group: 'music', lasting: true });
  await sleep(300);
  mixer.setPeopleTalking(true);
  await sleep(500);
  assert.ok(near(peaks.at(-1), 300), `down to 30% while they talk, got ${peaks.at(-1)}`);
  mixer.setPeopleTalking(false);
  const released = peaks.length;
  await sleep(1300);
  stop();
  await done;
  // Counted in frames, so a slow machine doesn't change it: about 50, a second, against 14 after the bot's own lines
  const back = peaks.findIndex((p, n) => n >= released && near(p, 1000)) - released;
  assert.ok(back >= 40 && back <= 60, `back up over about a second, took ${back} frames`);
});

test('music drops as far as the server set while people talk, and to the lower of that and the bot’s under both', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(1, 12);
  const { peaks, done } = record(mixer);
  const stop = mixer.add(steady('people-set-music.wav', 1000, 4), 1, undefined, { group: 'music', lasting: true });
  mixer.setPeopleDucked(NaN);
  assert.equal((mixer as unknown as { peopleDucked: number }).peopleDucked, 0.3, 'a host default that isn’t a number keeps 30%');
  mixer.setPeopleDucked(0.6);
  await sleep(300);
  mixer.setPeopleTalking(true);
  await sleep(500);
  assert.ok(near(peaks.at(-1), 600), `down to 60% while they talk, got ${peaks.at(-1)}`);
  mixer.setGroupGain('speech', 0);
  mixer.add(tone('people-set-line.wav', 440, 0.6), 1, undefined, { group: 'speech' });
  await sleep(500);
  assert.ok(near(peaks.at(-1), 300), `down to the bot’s 30% while its line is said too, got ${peaks.at(-1)}`);
  await sleep(1300);
  assert.ok(near(peaks.at(-1), 600), `back to 60% once it’s said, as they’re still talking, got ${peaks.at(-1)}`);
  // Changed while they talk, it follows at once
  mixer.setPeopleDucked(0);
  await sleep(500);
  assert.ok(near(peaks.at(-1), 0), `silent when set to drop all the way, got ${peaks.at(-1)}`);
  stop();
  await done;
});

test('lists what’s playing once per sound, leaving out the music, and stops one of them', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 12);
  const { done } = record(mixer);
  let changes = 0;
  mixer.on('playing', () => changes++);
  mixer.add(tone('tune.wav', 440, 5), 1, undefined, { group: 'music' });
  mixer.add(tone('honk-again.wav', 550, 5));
  await sleep(100);
  // Pressed again: the copy fading out doesn't show twice
  mixer.add(tone('honk-again.wav', 550, 5));
  mixer.add(tone('line.wav', 660, 5), 1, undefined, { group: 'speech', label: 'gg' });
  mixer.add(tone('room.wav', 330, 5), 1, undefined, { loop: true, label: 'Looping line', spoken: true });
  await sleep(100);
  const playing = mixer.playing();
  assert.deepEqual(
    playing.map((p) => [p.name, p.kind, p.loop]),
    [
      ['honk-again', 'sound', false],
      ['gg', 'speech', false],
      ['Looping line', 'speech', true],
    ],
  );
  assert.ok(playing.every((p) => p.elapsedMs >= 0 && p.elapsedMs < 2000));
  const before = changes;
  assert.equal(mixer.stopPlaying(playing[0].id), true);
  assert.equal(mixer.stopPlaying(playing[0].id), false, 'already stopped');
  assert.ok(changes > before, 'says what’s playing changed');
  assert.deepEqual(
    mixer.playing().map((p) => p.name),
    ['gg', 'Looping line'],
  );
  mixer.stopAll();
  await done;
  assert.deepEqual(mixer.playing(), []);
});

test('a tap on the room’s looping sound shows beside the loop, and stopping the tap leaves the loop', { skip: !hasFfmpeg }, async () => {
  const mixer = new Mixer(0.5, 12);
  const { done } = record(mixer);
  const file = tone('loop-and-tap.wav', 440, 2);
  mixer.add(file, 1, undefined, { loop: true });
  await sleep(100);
  mixer.add(file);
  await sleep(100);
  const [loop, tap] = mixer.playing();
  assert.deepEqual([loop.loop, tap.loop], [true, false]);
  assert.ok(loop.started && tap.started, 'both being heard');
  mixer.stopPlaying(tap.id);
  assert.deepEqual(
    mixer.playing().map((p) => p.id),
    [loop.id],
  );
  mixer.stopAll();
  await done;
});

test('says when a sound is first heard, once, and counts the frames it mixed', { skip: !hasFfmpeg }, async () => {
  perf.testing();
  const mixer = new Mixer(0.5, 12);
  const { peaks, done } = record(mixer);
  let heardAt = -1;
  let times = 0;
  mixer.add(tone('heard.wav', 440, 0.3), 1, undefined, {
    onHeard: () => {
      heardAt = peaks.length;
      times += 1;
    },
  });
  await done;
  assert.equal(times, 1);
  assert.equal(heardAt, peaks.findIndex((p) => p > 0), 'as its first frame is mixed');
  assert.match(perf.prometheus(), new RegExp(`^slopkeeper_mixer_frames_total ${peaks.length}$`, 'm'));
});
