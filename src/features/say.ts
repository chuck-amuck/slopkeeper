import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getVoiceConnection } from '@discordjs/voice';
import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  Events,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type Guild,
  type GuildMember,
  type Message,
  type PermissionsBitField,
  type VoiceBasedChannel,
} from 'discord.js';
import { logActivity } from '../activity.ts';
import { feeds } from '../changes.ts';
import { config } from '../config.ts';
import { db, transaction } from '../db.ts';
import { holdSounds, levelSpeech } from '../loudness.ts';
import * as perf from '../perf.ts';
import { DEFAULTS, idSetting, setSetting, setting, storedSetting } from '../settings.ts';
import { activeProfile, type Profile } from './chatProfiles.ts';
import type { Feature } from '../types.ts';
import { canSee, humansIn, talksToBot } from '../util.ts';
import { plural } from './gamestats.ts';
import { onPlaybackStop, play } from './voiceAudio.ts';
import { setGreeter } from './joinSounds.ts';
import { isLooping, refreshLoopRoom, setLoopSpeaker } from './loopRoom.ts';
import { type AddedVoice, addedVoices, type Curve, syncVoices, voicesGeneration, voiceState } from './voices.ts';
import { effectGain, onGainMeasured, soundKey } from './effectGains.ts';
import { startTuning } from './voiceTuning.ts';

/** How much longer speech gets, paired with the length_scale that gives it, from fastest to slowest */
export type Stretches = readonly (readonly [number, number])[];

/**
 * How much longer speech takes at each of Piper's length_scale values, measured across the default model's voices. It's far
 * from proportional, as each sound's length gets rounded: asking for 18% longer only gives about 5%
 */
const STRETCHES: Stretches = [
  [0.68, 0.5],
  [0.78, 0.7],
  [0.9, 0.8],
  [1, 1],
  [1.07, 1.2],
  [1.13, 1.3],
  [1.21, 1.4],
  [1.27, 1.5],
  [1.38, 1.6],
  [1.5, 1.8],
  [1.62, 2],
  [1.73, 2.2],
  [2, 2.5],
] as const;

/** The same, measured across the GLaDOS and HAL models, which stretch more evenly. Bender, Optimus Prime, TikTok and KSS (State broadcast) match it within 3% */
const CHARACTER_STRETCHES: Stretches = [
  [0.61, 0.5],
  [0.78, 0.7],
  [0.86, 0.8],
  [1, 1],
  [1.14, 1.2],
  [1.21, 1.3],
  [1.3, 1.4],
  [1.38, 1.5],
  [1.47, 1.6],
  [1.61, 1.8],
  [1.79, 2],
  [1.95, 2.2],
  [2.19, 2.5],
] as const;

/**
 * Measured on the Russian model reading English with its accent, which stretches between the two. JARVIS, Carl, Northern English
 * and the Australian voices match it within 5%
 */
const MIDDLE_STRETCHES: Stretches = [
  [0.66, 0.5],
  [0.78, 0.7],
  [0.88, 0.8],
  [1, 1],
  [1.09, 1.2],
  [1.17, 1.3],
  [1.26, 1.4],
  [1.34, 1.5],
  [1.4, 1.6],
  [1.57, 1.8],
  [1.72, 2],
  [1.86, 2.2],
  [2.09, 2.5],
] as const;

/** Measured on the Southern English woman, the one model only made in low quality, which can't go much faster */
const LOW_STRETCHES: Stretches = [
  [0.78, 0.5],
  [0.85, 0.7],
  [0.9, 0.8],
  [1, 1],
  [1.14, 1.2],
  [1.18, 1.3],
  [1.24, 1.4],
  [1.38, 1.5],
  [1.39, 1.6],
  [1.46, 1.8],
  [1.65, 2],
  [1.77, 2.2],
  [1.94, 2.5],
] as const;

type Group = 'Characters' | 'Accents';

export interface Voice {
  id: string;
  name: string;
  /** A model the voice container keeps besides its default one (see voice/start.sh) */
  model?: string;
  /** For a model with several speakers, numbered as they were when they were picked */
  speaker?: number;
  /** Piper's noise_scale and noise_w_scale, to change how much the sound and timing vary from the model's own */
  noise?: readonly [number, number];
  stretches?: Stretches;
  /** Multiplies the length_scale, for a model that sounds rushed at the same speed as the others */
  pace?: number;
  /** ffmpeg filters for a voice that's a style built on a model, run before the speech is levelled */
  effects?: string;
  /** Where the web UI lists an added voice. The built-in ones' groups are below */
  group?: Group;
  /** What a line made in it is kept by, for an added voice, whose settings can change. A built-in voice's is its id */
  key?: string;
}

/** An old state TV sound: narrowed, pushed forward, squeezed and with a hall's echo, turned up to match the others */
const BROADCAST_EFFECTS =
  'highpass=f=170,lowpass=f=6800,equalizer=f=2500:t=q:w=1.2:g=5,acompressor=threshold=0.05:ratio=8:attack=3:release=80:makeup=4,aecho=0.8:0.5:70|140:0.22|0.12,asoftclip=type=tanh,volume=6dB';

/** The default model's speakers the effect styles are built on */
const DEEP = 499;
const MAN = 400;
const WOMAN = 0;

/** An ffmpeg effect any voice can be said through, picked beside the voice */
export interface Effect {
  id: string;
  name: string;
  /** The default model's speaker it was a voice on, before effects were picked apart from voices. A new one has none */
  speaker?: number;
  /** Multiplies the voice's length_scale, as a pitch change makes speech sound rushed or dragged */
  pace?: number;
  /** ffmpeg filters, run after the voice's own and before levelling. The volume at the end matches that speaker without them */
  effects: string;
  /**
   * dB that makes it as loud as most voices are without it, used until it's measured on the voice it's said in. It
   * changes some voices' loudness far more than others', by up to 14 dB, so each pair is measured (voiceTuning.ts)
   */
  typical: number;
}

/** What a setting or a pick holds for no effect */
export const NO_EFFECT = 'none';

/** The effects, which were once voices of their own on the default model's speakers, and keep those voices' ids */
const EFFECTS: readonly Effect[] = [
  {
    id: 'demon', typical: 1.5,
    name: 'Demon',
    speaker: DEEP,
    pace: 1.1,
    // An octave and a fifth down, layered, with grit and a short echo
    effects:
      'asplit=2[a][b];[a]rubberband=pitch=0.5[a2];[b]rubberband=pitch=0.7[b2];[a2][b2]amix=inputs=2:weights=1 0.7:normalize=0,lowshelf=f=150:g=4,asoftclip=type=tanh,aecho=0.8:0.6:40|90:0.35|0.2,volume=3dB',
  },
  // Chipmunk style: the pitch goes up and the voice shrinks with it
  { id: 'helium', typical: 0.5, name: 'Helium', speaker: MAN, pace: 0.9, effects: 'rubberband=pitch=1.8' },
  { id: 'giant', typical: 2, name: 'Giant', speaker: DEEP, pace: 1.2, effects: 'rubberband=pitch=0.7,lowshelf=f=150:g=5,aecho=0.8:0.7:90|180:0.35|0.2,volume=1.6dB' },
  {
    id: 'robot', typical: -1,
    name: 'Robot',
    speaker: MAN,
    // Every frequency's phase flattened, which turns speech into a monotone buzz, then a metal ring
    effects: "afftfilt=real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75,aecho=0.8:0.8:8:0.4,volume=16dB",
  },
  {
    id: 'alien', typical: 1.5,
    name: 'Alien',
    speaker: WOMAN,
    effects: "rubberband=pitch=1.25,flanger=delay=3:depth=6:speed=0.6:regen=50,vibrato=f=7:d=0.35,aeval='val(0)*(0.65+0.35*sin(2*PI*90*t))',volume=7dB",
  },
  {
    id: 'radio', typical: -1,
    name: 'Walkie-talkie',
    speaker: MAN,
    pace: 0.95,
    // Narrow, overdriven and squeezed, with hiss
    effects:
      "highpass=f=500,lowpass=f=2800,volume=12dB,asoftclip=type=hard,volume=-12dB,acompressor=threshold=0.05:ratio=8:attack=2:release=60:makeup=4,aeval='val(0)+0.012*(random(0)*2-1)',volume=1.3dB",
  },
  {
    id: 'phone', typical: 0.5,
    name: 'Phone call',
    speaker: WOMAN,
    effects: 'highpass=f=300,lowpass=f=3400,aresample=8000,aresample=22050,equalizer=f=1500:t=q:w=1:g=4,acompressor=threshold=0.1:ratio=4:makeup=2',
  },
  {
    id: 'megaphone', typical: -1,
    name: 'Megaphone',
    speaker: MAN,
    pace: 0.95,
    effects: 'highpass=f=600,lowpass=f=4000,equalizer=f=1500:t=q:w=1:g=8,volume=10dB,asoftclip=type=atan,volume=-10dB,aecho=0.8:0.3:30:0.3,volume=18dB',
  },
  {
    id: 'stadium', typical: -0.5,
    name: 'Stadium PA',
    speaker: MAN,
    pace: 1.1,
    // Slapback from the stands, then a long tail
    effects: 'highpass=f=250,lowpass=f=6000,equalizer=f=2000:t=q:w=1:g=4,aecho=0.8:0.6:180|360|540:0.4|0.25|0.15,aecho=0.8:0.85:60|117|173:0.3|0.25|0.2,volume=8dB',
  },
  {
    id: 'newsreel', typical: -1,
    name: 'Newsreel',
    speaker: MAN,
    pace: 0.88,
    // A 1940s film soundtrack: narrow, squeezed, a slow wow, and crackle
    effects:
      "highpass=f=250,lowpass=f=4500,equalizer=f=1500:t=q:w=1:g=4,acompressor=threshold=0.08:ratio=6:makeup=3,vibrato=f=0.7:d=0.03,aeval='val(0)+if(lt(random(0),0.0008),0.25*(random(1)*2-1),0)+0.006*(random(2)*2-1)',volume=0.8dB",
  },
  { id: 'cathedral', typical: -0.5, name: 'Cathedral', speaker: MAN, pace: 1.15, effects: 'aecho=0.8:0.9:120|240|370|510|660|820:0.5|0.4|0.32|0.25|0.18|0.12' },
  {
    id: 'underwater', typical: 1,
    name: 'Underwater',
    speaker: MAN,
    pace: 1.1,
    effects: 'lowpass=f=800,rubberband=pitch=0.92,vibrato=f=5:d=0.5,chorus=0.6:0.9:50|60:0.4|0.32:0.25|0.4:2|1.3,volume=2.3dB',
  },
  {
    id: 'ghost', typical: -0.5,
    name: 'Ghost',
    speaker: WOMAN,
    pace: 1.25,
    // An echo run backwards, so it swells in before each word, and a tremble
    effects: 'highpass=f=200,rubberband=pitch=1.08,areverse,aecho=0.8:0.9:80|160|260|400:0.45|0.35|0.25|0.15,areverse,tremolo=f=5:d=0.3,aecho=0.8:0.7:300:0.3,volume=8dB',
  },
  {
    id: 'trailer', typical: 1,
    name: 'Trailer narrator',
    speaker: DEEP,
    pace: 1.15,
    effects: 'rubberband=pitch=0.85,lowshelf=f=120:g=6,acompressor=threshold=0.1:ratio=4:makeup=2,aecho=0.8:0.6:80|160:0.3|0.2,volume=3.6dB',
  },
  // The old loudspeaker State broadcast is said through, for any voice
  { id: 'loudspeaker', name: 'Old loudspeaker', effects: BROADCAST_EFFECTS, typical: 0.5 },
];

/**
 * The built-in voices besides the styles: English accents and other languages reading English. Characters are added in
 * the web UI (see voices.ts), so the public code and image carry none. Each is turned up or down to be as loud as the
 * default model's voices once levelled, which the limiter in levelling squeezes, so a cut of several dB lowers it far less
 */
const BUILT_IN: readonly Voice[] = [
  // The default model's speakers the effects were first made on, as they sound without them
  { id: 'american-man', name: 'American man', speaker: MAN },
  { id: 'american-woman', name: 'American woman', speaker: WOMAN },
  { id: 'american-deep', name: 'Deep American man', speaker: DEEP },
  // English models with British, Irish and Australian accents
  { id: 'scottish', name: 'Scottish', model: 'alba', stretches: CHARACTER_STRETCHES, effects: 'volume=-2dB' },
  { id: 'northern', name: 'Northern English', model: 'northern', stretches: MIDDLE_STRETCHES, effects: 'volume=4dB' },
  { id: 'southern-woman', name: 'Southern English woman', model: 'southern_female', stretches: LOW_STRETCHES },
  { id: 'southern-man', name: 'Southern English man', model: 'southern_male', speaker: 0, stretches: CHARACTER_STRETCHES, effects: 'volume=4dB' },
  // Its recordings' license asks for the voice to be called Jenny
  { id: 'irish', name: 'Irish (Jenny)', model: 'jenny', stretches: CHARACTER_STRETCHES, effects: 'volume=-6.5dB' },
  // Two of the model's ten readers, the lowest and highest voiced
  { id: 'australian-man', name: 'Australian man', model: 'australian', speaker: 6, stretches: MIDDLE_STRETCHES, effects: 'volume=-3.5dB' },
  { id: 'australian-woman', name: 'Australian woman', model: 'australian', speaker: 7, stretches: MIDDLE_STRETCHES },
  // Models in other languages reading English with an accent (voice/accent.py), turned up or down to match the others.
  // State broadcast reads Korean as it is, goes 15% slower, as an announcer reads, and has a style's effects
  { id: 'broadcast', name: 'State broadcast', model: 'kss', pace: 1.15, stretches: CHARACTER_STRETCHES, effects: BROADCAST_EFFECTS },
  { id: 'russian', name: 'Russian', model: 'dmitri', stretches: MIDDLE_STRETCHES, effects: 'volume=-1dB' },
  { id: 'spanish', name: 'Spanish', model: 'davefx', stretches: CHARACTER_STRETCHES, effects: 'volume=-3dB' },
  // The emotional model's neutral speaker, which leaves its drunk, whispering and other speakers free to add
  { id: 'german', name: 'German', model: 'thorsten', speaker: 4, stretches: CHARACTER_STRETCHES, effects: 'volume=-0.5dB' },
];

/** The measured curve each added voice can follow */
export const CURVE_STRETCHES: Record<Curve, Stretches> = { character: CHARACTER_STRETCHES, default: STRETCHES, middle: MIDDLE_STRETCHES, low: LOW_STRETCHES };

/** An added voice as it speaks: its model in the voice container, with its settings */
export function asVoice(v: AddedVoice, file: string): Voice {
  return {
    id: v.id,
    name: v.name,
    model: file,
    group: v.group,
    speaker: v.speaker ?? undefined,
    pace: v.pace === 1 ? undefined : v.pace,
    noise: v.noise ?? undefined,
    stretches: CURVE_STRETCHES[v.curve],
    effects: v.volume ? `volume=${v.volume}dB` : undefined,
    key: JSON.stringify([v.id, file, v.speaker, v.volume, v.pace, v.noise, v.curve]),
  };
}

/** The voices and effects in the code, whose ids and names added voices can't take, as an effect's were a voice's */
export const FIXED_VOICES: readonly { id: string; name: string }[] = [...BUILT_IN, ...EFFECTS];

/** Every effect on offer */
export const effects = (): readonly Effect[] => EFFECTS;

/** An effect by its id, or its name as someone might type it into /say */
const effectCalled = (typed: string) => EFFECTS.find((e) => e.id === typed) ?? EFFECTS.find((e) => e.name.toLowerCase() === typed.trim().toLowerCase());

/** An effect's name, or undefined for one that's gone */
export const effectName = (id: string) => (id === NO_EFFECT ? 'No effect' : EFFECTS.find((e) => e.id === id)?.name);

/**
 * A pick from before effects were apart from voices, by the voice's id or name: the voice it was made on, and the
 * effect. Settings are moved over when the bot starts, but a device's last pick, an old tab or TTS_VOICE can still say one
 */
export function oldEffectVoice(typed: string | null | undefined): { voice: string; effect: string } | null {
  const effect = typed ? effectCalled(typed) : undefined;
  return effect?.speaker !== undefined ? { voice: BUILT_IN.find((v) => v.model === undefined && v.speaker === effect.speaker)!.id, effect: effect.id } : null;
}

let built: { generation: number; list: readonly Voice[] } | null = null;

/** Every voice on offer: the built-in ones and the added ones whose models the voice container has */
export function voices(): readonly Voice[] {
  if (built?.generation !== voicesGeneration()) {
    const added = addedVoices().flatMap((v) => {
      const state = voiceState(v.id);
      return state.state === 'ready' && state.file ? [asVoice(v, state.file)] : [];
    });
    built = { generation: voicesGeneration(), list: [...BUILT_IN, ...added] };
  }
  return built.list;
}

/** How the web UI groups the voices: the built-in ones are all accents, and an added one is in the group it was given */
export const voiceGroup = (voice: Voice) => (BUILT_IN.includes(voice) ? 'Accents' : (voice.group ?? 'Characters'));

/** A voice's name, even one that's still downloading, or undefined for one that's gone */
export const voiceName = (id: string) => voices().find((v) => v.id === id)?.name ?? addedVoices().find((v) => v.id === id)?.name;

/** Why a voice someone picked isn't on offer, or null if it is */
export function missingVoice(id: string): string | null {
  if (!id || oldEffectVoice(id) || voices().some((v) => v.id === id)) return null;
  const added = addedVoices().find((v) => v.id === id);
  if (!added) return `${id} isn’t a voice any more`;
  const { state } = voiceState(id);
  if (state === 'failed') return `${added.name} couldn’t be downloaded`;
  return `${added.name} is still downloading`;
}

/** The voice anything falls back to when the ones asked for aren't there */
const FALLBACK_VOICE = BUILT_IN.find((v) => v.id === 'southern-man')!;

/**
 * The voice a server uses when nobody picks one, or the one given. One that isn't on offer, removed or still downloading,
 * falls back to the server's default, then the bot's, then Southern English man
 */
export function serverVoice(guildId: string, id: string | null = setting(guildId, 'ttsVoice')): Voice {
  const find = (wanted: string | null) => {
    const id = oldEffectVoice(wanted)?.voice ?? wanted;
    return voices().find((v) => v.id === id);
  };
  return find(id) ?? find(setting(guildId, 'ttsVoice')) ?? find(DEFAULTS.ttsVoice) ?? FALLBACK_VOICE;
}

/**
 * The effect to say a line through, or null for none. `id` is one picked with it, NO_EFFECT for none on purpose, and
 * undefined for the server's default. An old effect voice picked as `voiceId` brings its effect when none is picked
 */
export function serverEffect(guildId: string, id?: string | null, voiceId?: string | null): Effect | null {
  if (id === NO_EFFECT) return null;
  const picked = id ? EFFECTS.find((e) => e.id === id) : undefined;
  if (picked) return picked;
  // The server's voice can still be an old one only when nothing, not even TTS_EFFECT, has picked an effect
  const old = oldEffectVoice(voiceId) ?? (storedSetting(guildId, 'ttsEffect') === undefined && setting(guildId, 'ttsEffect') === NO_EFFECT ? oldEffectVoice(setting(guildId, 'ttsVoice')) : null);
  if (old) return EFFECTS.find((e) => e.id === old.effect)!;
  return EFFECTS.find((e) => e.id === setting(guildId, 'ttsEffect')) ?? null;
}

/** A voice by its id, or by its name as someone might type it into /say instead of picking it */
const voiceCalled = (typed: string) => {
  const id = oldEffectVoice(typed)?.voice ?? typed;
  return voices().find((v) => v.id === id) ?? voices().find((v) => v.name.toLowerCase() === typed.trim().toLowerCase());
};

const SPEAK_TIMEOUT_MS = 15_000;
// And this much more for each character, as a long paragraph takes a while: 3,350 characters took about 8 s
const SPEAK_TIMEOUT_PER_CHAR_MS = 10;
/** Lines waiting behind the one being said */
const MOST_WAITING = 5;
/** A line that takes this long from being asked for to being heard is kept for a look */
const SLOW_SPEECH_S = 4;
// A longer line is slow later, as it takes longer to make
const SLOW_SPEECH_PER_1000_CHARS_S = 3;
const MOST_PHRASES = 25;
/** After this, the next message from the same person gets their name read again */
const SAME_SPEAKER_MS = 30_000;
const LINK = /https?:\/\/\S+/g;
/** Discord's own limit on the option. The server's limit is applied to what gets read out, so a mention doesn't count as its id */
// The most Discord lets a command's text option hold
const LONGEST_TYPED = 6000;
// A preview only needs to show how the voice sounds, not say a whole paragraph
const LONGEST_PREVIEW = 300;
/** Lines up to this long are timed apart from longer ones, which take seconds more to make and would hide a slow voice container */
const SHORT_LINE = 300;
// The activity log shows how a long line starts
const LOGGED_CHARS = 200;
const UNAVAILABLE = 'The voice isn’t available right now. Try again in a moment.';
const STOPPED = 'Stopped before that was said.';

interface Line {
  channel: VoiceBasedChannel;
  text: string;
  voice: Voice;
  effect: Effect | null;
  /** Runs once the line starts playing, or with why it never will */
  started: (problem: string | null) => void;
  /** From being asked for to being heard */
  trace: perf.Trace;
  /** Who asked, for Stats: null for an announcement */
  who: string | null;
  kind: LineKind;
}

/** How a line came to be said: someone saying it, a message read out, or an announcement */
type LineKind = 'say' | 'message' | 'announcement';

const insertLine = db.prepare('INSERT INTO speech_lines (guild_id, at, user_id, voice, characters, kind, effect) VALUES (?, ?, ?, ?, ?, ?, ?)');

interface Queue {
  lines: Line[];
  running: boolean;
  /** Cancels the line being made, for when it isn't playing yet */
  cancel?: AbortController;
}

const queues = new Map<string, Queue>();
const lastLine = new Map<string, number>();
const lastReader = new Map<string, { id: string; at: number }>();
let folder: string | undefined;

function queueFor(guildId: string) {
  let queue = queues.get(guildId);
  if (!queue) queues.set(guildId, (queue = { lines: [], running: false }));
  return queue;
}

const CURRENCIES: Record<string, readonly [string, string, string, string]> = {
  $: ['dollar', 'dollars', 'cent', 'cents'],
  '£': ['pound', 'pounds', 'penny', 'pence'],
  '€': ['euro', 'euros', 'cent', 'cents'],
};

const SCALES: Record<string, string> = { k: 'thousand', m: 'million', b: 'billion', bn: 'billion' };

/** "$5.50" as "5 dollars 50" and "$5k" as "5 thousand dollars", as Piper would say "dollar five point five zero" */
function money(sign: string, whole: string, part: string | undefined, scale: string | undefined) {
  const [one, many, oneSmall, manySmall] = CURRENCIES[sign];
  if (scale) return `${whole}${part ? `.${part}` : ''} ${SCALES[scale.toLowerCase()]} ${many}`;
  const units = Number(whole.replaceAll(',', ''));
  const small = part && part !== '00' ? Number(part) : 0;
  if (units === 0 && small) return `${small} ${small === 1 ? oneSmall : manySmall}`;
  return `${whole} ${units === 1 ? one : many}${small ? ` ${small}` : ''}`;
}

const VOWEL_LETTER = /[aeiouyàáâäèéêëìíîïòóôöùúûü]/iu;
/** How long a drawn-out sound is held at normal speed: three letters, then more for each letter after, up to the longest */
const HOLD_FROM_S = 0.6;
const HOLD_PER_LETTER_S = 0.2;
const LONGEST_HOLD_S = 1.5;
/** As many as the voice container looks for in a line (voice/serve.py) */
const MOST_HELD = 10;

/** A drawn-out word as Piper's given it, the time it's said in the line it is (from 0), the sound to hold, and for how long */
export interface Held {
  word: string;
  nth: number;
  sound: 'vowel' | 'end';
  /** Which vowel sound in the word, from 0, or -1 for the last */
  vowel: number;
  seconds: number;
}

/** As long a word as the voice container looks for */
const LONGEST_HELD_WORD = 40;
const STRETCH = /(\p{L})\1{2,}/giu;
const VOWEL_GROUPS = /[aeiouyàáâäèéêëìíîïòóôöùúûü]+/giu;

/** How many vowels are spelled before a stretch in a word, as the vowel sound to hold. A y that starts a word isn't one */
function vowelsBefore(start: string) {
  const letters = start.replace(/^y/i, '');
  const groups = letters.match(VOWEL_GROUPS)?.length ?? 0;
  // One running into the stretch, like the u of "bueeeno", is part of it
  return VOWEL_LETTER.test(letters.at(-1) ?? '') ? groups - 1 : groups;
}

/** A word with its stretches taken out, and the sound to hold, if any: the last one stretched */
function plainWord(word: string): { plain: string; hold?: Omit<Held, 'word' | 'nth'> } {
  let plain = '';
  let from = 0;
  let hold: Omit<Held, 'word' | 'nth'> | undefined;
  for (const { 0: run, 1: letter, index: at } of word.matchAll(STRETCH)) {
    plain += word.slice(from, at);
    from = at + run.length;
    const end = from === word.length;
    const vowel = VOWEL_LETTER.test(letter);
    if (!vowel && !end) {
      plain += run.length >= 4 ? letter + letter : run;
      continue;
    }
    hold = { sound: vowel ? 'vowel' : 'end', vowel: end ? -1 : vowelsBefore(plain), seconds: Math.round(Math.min(LONGEST_HOLD_S, HOLD_FROM_S + HOLD_PER_LETTER_S * (run.length - 3)) * 100) / 100 };
    plain += !end || (!vowel && letter.toLowerCase() === 'm') ? letter + letter : letter;
  }
  return { plain: plain + word.slice(from), hold };
}

/**
 * Drawn-out words, as the voice can't say "nooooo": "noo-oh" is what Piper makes of it. Each is given as the plain word, and
 * the voice container says where its sound is, to be held (see holdSounds):
 * - a vowel stretched at the end holds the word's last vowel sound, and goes to one letter, as "noo" reads as "new"
 * - a vowel stretched in the middle holds that vowel ("baaaby"), and goes to two letters ("goooood"), as which it should be
 *   can't be told
 * - other letters stretched at the end hold the last sound ("yesss", "hmmm"), with m's kept at two, as "hm" is spelled
 * - other letters in the middle aren't held, and only four or more go to two: three can be real German ("Schifffahrt")
 * Roman numerals, words of one letter ("AAA", "xxx") and Piper's own [[ phonemes ]] stay as they are
 */
export function heldWords(text: string): { text: string; held: Held[] } {
  const held: Held[] = [];
  // How many times each word's been said so far, for the voice container to hold the right one
  const said = new Map<string, number>();
  const plain = text
    .split(/(\[\[[^\]]*\]\])/)
    .map((part) =>
      part.startsWith('[[')
        ? part
        : part.replace(/\p{L}+/gu, (word) => {
            const { plain, hold } = /^(\p{L})\1*$/iu.test(word) || /^[IVXLCDM]+$/.test(word) ? { plain: word } : plainWord(word);
            const key = plain.toLowerCase();
            const nth = said.get(key) ?? 0;
            said.set(key, nth + 1);
            if (hold && held.length < MOST_HELD && plain.length <= LONGEST_HELD_WORD) held.push({ word: plain, nth, ...hold });
            return plain;
          }),
    )
    .join('');
  return { text: plain, held };
}

/**
 * Sounds typed without a vowel, which Piper spells out ("hm" was "aitch em", "grr" "gee are are"), as it says them. One
 * typed long ("hmmm", "grrrr") keeps its letters, to be held like any drawn-out word (heldWords). "mm" after a number is
 * millimetres, and HM and MM can be short for something, so those stay. So does "mmm": its "em em em" runs together into
 * a hum, which sounds more like it than "hmm" does
 */
const SOUNDS: [RegExp, (word: string) => string][] = [
  [/^h+r*m+$/i, (word) => `h${'m'.repeat(Math.max(2, count(word, 'm')))}`],
  [/^h+m+(?:ph|f)+$/i, () => 'humph'],
  [/^sh{2,}$/i, (word) => (count(word, 'h') < 3 ? 'shush' : `shus${'h'.repeat(count(word, 'h'))}`)],
  [/^br{2,}$/i, (word) => `bu${'r'.repeat(count(word, 'r'))}`],
  [/^gr{2,}$/i, (word) => `gu${'r'.repeat(count(word, 'r'))}`],
];

const count = (word: string, letter: string) => word.toLowerCase().split(letter).length - 1;

function sound(word: string) {
  if (word.length <= 2 && word === word.toUpperCase()) return word;
  const said = SOUNDS.find(([is]) => is.test(word))?.[1](word);
  if (!said) return word;
  if (word === word.toUpperCase()) return said.toUpperCase();
  return word[0] === word[0].toUpperCase() ? said[0].toUpperCase() + said.slice(1) : said;
}

/** A full stop after these doesn't end a sentence for Piper either, so the next word isn't given a capital */
const NOT_AN_END = new Set(['etc', 'vs', 'approx']);

/**
 * Fixes what Piper reads oddly, each found by looking at the sounds it makes of them (the voice container's phonemize):
 * - a full stop starts a new sentence only before a capital, so "No. stop" ran on. "..." ran the words together
 * - Dr., Mr., Mrs. and St. end a sentence, though it reads them right (Saint or Street by what's around it) without the stop
 * Drawn-out words ("nooo") are left as typed, to be held when they're said (heldWords)
 * - "$5" was "dollar five"
 * - "hm", "hmph", "shh", "brr" and "grr" were spelled out (SOUNDS)
 */
export function readable(text: string) {
  return (
    text
      .replace(/([$£€])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(k|m|bn|b)?(?![\d\p{L}]|[.,]\d)/giu, (_, sign: string, whole: string, part?: string, scale?: string) =>
        money(sign, whole, part?.padEnd(scale ? 1 : 2, '0'), scale),
      )
      .replace(/(?<![\p{L}\p{N}'’-]|\d\s)\p{L}+(?![\p{L}\p{N}'’-])/gu, sound)
      // Mr. and Mrs. never end one. St. and Dr. after a name are Street and Drive, which can
      .replace(/\b(Mr|Mrs)\.(?=\s+\S)/g, '$1')
      .replace(/(?<!\p{Lu}\p{L}*\s+)\b(Dr|St)\.(?=\s+\p{Lu})/gu, '$1')
      .replace(/\bMs\.?(?=\s+\p{Lu})/gu, 'Miz')
      .replace(/\s*(?:\.{3,}|…)+\s*/g, '. ')
      .replace(/([!?])\.(?=\s|$)/g, '$1')
      // What "..." at the start left
      .replace(/^\s*\.\s+/, '')
      .replace(/(?<=(?:^|[^\p{L}\p{N}'’])([\p{L}\p{N}'’]+)["'’”)\]]*\.["'’”)\]]*\s+)\p{Ll}/gu, (letter: string, word: string) =>
        word.length < 2 || NOT_AN_END.has(word.toLowerCase()) ? letter : letter.toUpperCase(),
      )
      .trim()
  );
}

/** What should be read out. Discord's markup would otherwise come out as long strings of digits */
export function speechFor(guild: Guild, typed: string) {
  const plain = typed
    .replace(/<@!?(\d+)>/g, (_, id: string) => guild.members.cache.get(id)?.displayName ?? 'someone')
    .replace(/<@&(\d+)>/g, (_, id: string) => guild.roles.cache.get(id)?.name ?? 'a role')
    .replace(/<#(\d+)>/g, (_, id: string) => {
      const channel = guild.channels.cache.get(id);
      return channel && canSee(guild, channel) ? channel.name : 'a channel';
    })
    .replace(/<a?:(\w+):\d+>/g, ' $1 ')
    .replace(LINK, 'link')
    // An @name or #channel as typed, or in a chat answer, is read as the name: the voices say “at” and “hash”. Not
    // inside a word, so an email address is left alone, and not before a number, which can be “number one”
    .replace(/(?<![\p{L}\p{N}_.])[@#](?=\p{L})/gu, '')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}‍️]/gu, ' ')
    .replace(/[*~`|]/g, '')
    .replace(/_/g, ' ')
    // A heading or a line that doesn't end a sentence gets a pause after it, rather than running into the next
    .replace(/([\p{L}\p{N})])[ \t]*(?:\r?\n\s*)+/gu, '$1. ')
    .replace(/\s+/g, ' ');
  return readable(plain).replace(/\s+/g, ' ').trim();
}

/**
 * Says a line into a WAV file, levelled like any other speech, for the looping room to play over and over. A null
 * effect is the server's default one. Throws why it couldn't, for the user
 */
async function speakToFile(guild: Guild, typed: string, voiceId: string, effectId: string | null, file: string) {
  if (!config.voiceUrl) throw new Error('Text to speech isn’t set up on this bot. It needs VOICE_URL.');
  const text = speechFor(guild, typed);
  if (!hasWords(text)) throw new Error('There’s nothing in that to say.');
  const voice = serverVoice(guild.id, voiceId);
  const effect = serverEffect(guild.id, effectId, voiceId);
  const made = await lineAudio(text, voice, effect, pacing(guild.id), new AbortController().signal).catch((err: unknown) => {
    // Anything else, like ffmpeg failing, says what it is
    throw err instanceof VoiceDown ? new Error('The voice container isn’t answering, so the looping speech can’t be made.') : err;
  });
  writeFileSync(file, made);
}

/** The length_scale that gives a speed, as a percentage of the voice's natural speed */
export function lengthFor(speed: number, stretches = STRETCHES) {
  const stretch = 100 / speed;
  const next = stretches.findIndex(([longer]) => longer >= stretch);
  if (next === -1) return stretches.at(-1)![1];
  if (next === 0) return stretches[0][1];
  const [[fromStretch, fromLength], [toStretch, toLength]] = [stretches[next - 1], stretches[next]];
  return Math.round((fromLength + ((toLength - fromLength) * (stretch - fromStretch)) / (toStretch - fromStretch)) * 100) / 100;
}

/** How a server's lines are paced: its speed, and the pause between sentences */
interface Pacing {
  speed: number;
  pauseMs: number;
}

const pacing = (guildId: string): Pacing => ({ speed: setting(guildId, 'ttsSpeed'), pauseMs: setting(guildId, 'ttsPauseMs') });

/** A sound in a line to hold, from its start to its end sample, for this long */
export interface Hold {
  start: number;
  end: number;
  seconds: number;
}

async function speech(text: string, voice: Voice, effect: Effect | null, { speed, pauseMs }: Pacing, signal: AbortSignal, trace?: perf.Trace) {
  const asked = performance.now();
  const { text: said, held } = heldWords(text);
  const pace = (voice.pace ?? 1) * (effect?.pace ?? 1);
  // A model the container doesn't have gets its default one instead, with no error, so voice/start.sh fetches every model named here
  const res = await fetch(`${config.voiceUrl}/synthesize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: said,
      voice: voice.model,
      speaker_id: voice.speaker,
      length_scale: Math.round(lengthFor(speed, voice.stretches) * pace * 100) / 100,
      noise_scale: voice.noise?.[0],
      noise_w_scale: voice.noise?.[1],
      // The voice container's own, as Piper's would turn some lengths into noise (voice/serve.py)
      sentence_silence: pauseMs / 1000,
      held: held.length ? held.map(({ word, nth, sound, vowel }) => ({ word, nth, sound, vowel })) : undefined,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(SPEAK_TIMEOUT_MS + text.length * SPEAK_TIMEOUT_PER_CHAR_MS)]),
  });
  if (!res.ok) throw new Error(`Voice container said HTTP ${res.status}`);
  const audio = Buffer.from(await res.arrayBuffer());
  // Its own times (voice/serve.py): loading a model it had let go, and saying the line
  const took = perf.serverTiming(res.headers.get('server-timing'));
  const load = took.get('load') ?? 0;
  const synth = took.get('synth');
  if (load > 0) perf.time('voice_model_load_seconds', load);
  if (synth !== undefined) perf.time('voice_synth_seconds', synth, { voice: voice.id });
  trace?.part('voice container', (performance.now() - asked) / 1000, 'making');
  if (load > 0) trace?.part('loading the voice', load, 'voice container');
  if (synth !== undefined) trace?.part('saying it', synth, 'voice container');
  // Where each drawn-out word's sound is, in order, or "-" where it couldn't be found. Held longer when the speech is slower
  const spans = (res.headers.get('x-held') ?? '').split(',');
  const holds: Hold[] = held.flatMap((h, i) => {
    const [start, end] = (spans[i] ?? '').split(':').map(Number);
    return Number.isInteger(start) && Number.isInteger(end) && end > start ? [{ start, end, seconds: Math.round(((h.seconds * 100) / speed) * pace * 100) / 100 }] : [];
  });
  return { audio, holds };
}

/** Most of what's said again soon is a saved line, a preview then the same line said, or a looping room's speech */
const KEEP_SPOKEN_BYTES = 24 * 1024 * 1024;
const LONGEST_KEPT_BYTES = 4 * 1024 * 1024;
/**
 * Kept no longer than this. A voice container still fetching a model answers in its default voice, with no error, and
 * that shouldn't stick to a line for good
 */
const KEEP_SPOKEN_MS = 30 * 60_000;
/** Lines lately made, levelled and ready to play, oldest first. In memory, so a restart or a change to a voice starts afresh */
const spoken = new Map<string, { audio: Buffer; at: number }>();
let spokenBytes = 0;
/** Lines being made right now, so asking for one twice at once makes it once */
const making = new Map<string, Promise<Buffer>>();

/** Whether a line is being made or said anywhere, which measuring a voice waits for */
const speechBusy = () => making.size > 0 || [...queues.values()].some((q) => q.running);

/** The voice container didn't answer, as opposed to the levelling after it failing */
class VoiceDown extends Error {}

function forgetLine(key: string) {
  const old = spoken.get(key);
  if (!old) return;
  spoken.delete(key);
  spokenBytes -= old.audio.length;
}

function keepLine(key: string, audio: Buffer) {
  if (audio.length > LONGEST_KEPT_BYTES) return;
  forgetLine(key);
  spoken.set(key, { audio, at: Date.now() });
  spokenBytes += audio.length;
  for (const [oldKey] of spoken) {
    if (spokenBytes <= KEEP_SPOKEN_BYTES) break;
    forgetLine(oldKey);
  }
}

/** The ffmpeg filters a line goes through before levelling: the voice's own, then the effect's, turned up or down for this voice */
const filtersFor = (voice: Voice, effect: Effect | null, gain: number) => [voice.effects, effect && `${effect.effects},volume=${gain}dB`].filter(Boolean).join(',') || undefined;

async function makeLine(text: string, voice: Voice, effect: Effect | null, gain: number, paced: Pacing, trace?: perf.Trace): Promise<Buffer> {
  folder ??= mkdtempSync(path.join(tmpdir(), 'slopkeeper-say-'));
  const file = path.join(folder, `made-${randomUUID()}.wav`);
  const unlevelled = `${file}.raw.wav`;
  const held = `${file}.held.wav`;
  try {
    const { audio: raw, holds } = await speech(text, voice, effect, paced, new AbortController().signal, trace).catch((err: unknown) => {
      throw new VoiceDown(err instanceof Error ? err.message : String(err));
    });
    writeFileSync(unlevelled, raw);
    const levelling = performance.now();
    // Said without them if they can't be held, rather than not at all
    const holding = holds.length > 0 && (await holdSounds(unlevelled, held, holds, raw.readUInt32LE(24)).then(
      () => true,
      (err: unknown) => (console.error('Couldn’t hold a drawn-out word, so the line is said without:', err), false),
    ));
    await levelSpeech(holding ? held : unlevelled, file, filtersFor(voice, effect, gain));
    trace?.part('levelling and effects', (performance.now() - levelling) / 1000, 'making');
    return readFileSync(file);
  } finally {
    rmSync(file, { force: true });
    rmSync(unlevelled, { force: true });
    rmSync(held, { force: true });
  }
}

/**
 * A line levelled and ready to play, made again only if it isn't one of the lines lately made or being made. `trace`
 * hears how it was made, if this is the ask that makes it
 */
async function lineAudio(text: string, voice: Voice, effect: Effect | null, paced: Pacing, signal: AbortSignal, trace?: perf.Trace): Promise<Buffer> {
  const { key, gain } = lineKey(text, voice, effect, paced);
  const kept = spoken.get(key);
  if (kept && Date.now() - kept.at < KEEP_SPOKEN_MS) {
    // To the newest end, so lines said often are the last to go
    spoken.delete(key);
    spoken.set(key, kept);
    if (trace) trace.detail.kept = true;
    return kept.audio;
  }
  if (trace) trace.detail.kept = false;
  forgetLine(key);
  let made = making.get(key);
  // Someone else asked for it a moment ago: its steps are in their timing
  if (made && trace) trace.detail.sharedWithAnother = true;
  if (!made) {
    // Made for whoever asks for it meanwhile, so one caller's Stop doesn't fail the others. A stopped line is still
    // finished and kept, as it's often said again straight after
    const from = performance.now();
    made = makeLine(text, voice, effect, gain, paced, trace).then((audio) => {
      perf.time('speech_make_seconds', (performance.now() - from) / 1000, { length: text.length > SHORT_LINE ? 'long' : 'short' });
      keepLine(key, audio);
      return audio;
    });
    making.set(key, made);
    const settled = () => void (making.get(key) === made && making.delete(key));
    made.then(settled, settled);
  }
  signal.throwIfAborted();
  return Promise.race([made, new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
}

function lineKey(text: string, voice: Voice, effect: Effect | null, paced: Pacing) {
  // The effect's correction too, which changes once the pair is measured
  const gain = effect ? effectGain(voice, effect) : 0;
  // An added voice's settings too, as they can change, and a preview can try ones not saved yet
  return { key: JSON.stringify([voice.key ?? voice.id, effect?.id ?? null, gain, paced.speed, paced.pauseMs, text]), gain };
}

/** Whether a line is one of those lately made, or being made, so asking for it costs the voice container nothing */
function isKept(text: string, voice: Voice, effect: Effect | null, paced: Pacing) {
  const { key } = lineKey(text, voice, effect, paced);
  const kept = spoken.get(key);
  return making.has(key) || (kept !== undefined && Date.now() - kept.at < KEEP_SPOKEN_MS);
}

/** For tests: forgets every line lately made, and the previews asked for */
export function forgetSpoken() {
  spoken.clear();
  making.clear();
  spokenBytes = 0;
  previewsAt.clear();
}

const PREVIEW_EVERY_MS = 2_000;
const PREVIEWS_PER_MINUTE = 12;
/** Server id → when its recent previews were asked for */
const previewsAt = new Map<string, number[]>();

/**
 * A line in a voice, as a WAV file, for the web UI to play in the browser so someone can hear a voice before the
 * whole call does. A blank line gets the voice saying its name. `effectId` is as for serverEffect. Throws a TooSoon when
 * a server asks for ones it doesn't have too often
 */
export async function previewSpeech(guild: Guild, typed: string, chosen: string | Voice, effectId?: string, whole = false): Promise<Buffer> {
  if (!config.voiceUrl) throw new Error('Text to speech isn’t set up on this bot.');
  const voice = typeof chosen === 'string' ? serverVoice(guild.id, chosen) : chosen;
  const effect = serverEffect(guild.id, effectId, typeof chosen === 'string' ? chosen : undefined);
  // A whole line is an answer tried in the web UI, or a line said, heard as it would be in voice
  const longest = speechFor(guild, typed).slice(0, setting(guild.id, 'ttsMaxChars'));
  const text = typed.trim() ? (whole ? longest : previewPart(longest)) : `Hi, this is ${voice.name}.`;
  const paced = pacing(guild.id);
  // One the bot still has costs the voice container nothing
  if (!isKept(text, voice, effect, paced)) notePreview(guild.id);
  if (!hasWords(text)) throw new Error('There’s nothing in that to say.');
  return lineAudio(text, voice, effect, paced, new AbortController().signal);
}

/** Counts a preview, or throws a TooSoon if a server's asked for them too often */
function notePreview(guildId: string) {
  const now = Date.now();
  const recent = (previewsAt.get(guildId) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= PREVIEWS_PER_MINUTE || now - (recent.at(-1) ?? 0) < PREVIEW_EVERY_MS) throw new TooSoon();
  previewsAt.set(guildId, [...recent, now]);
}

/** The start of a long line, up to the end of a sentence or else a word */
export function previewPart(text: string) {
  if (text.length <= LONGEST_PREVIEW) return text;
  const start = text.slice(0, LONGEST_PREVIEW);
  const sentence = start.search(/[.!?](?=[^.!?]*$)/);
  if (sentence > LONGEST_PREVIEW / 3) return start.slice(0, sentence + 1);
  const space = start.lastIndexOf(' ');
  return space > 0 ? start.slice(0, space) : start;
}

/** A server asked for previews faster than they're allowed */
export class TooSoon extends Error {
  constructor() {
    super('Wait a moment before the next preview.');
  }
}

async function sayLine(queue: Queue, { channel, text, voice, effect, started, trace, who, kind }: Line) {
  const guildId = channel.guild.id;
  const cancel = (queue.cancel = new AbortController());
  trace.step(perf.WAITING);
  folder ??= mkdtempSync(path.join(tmpdir(), 'slopkeeper-say-'));
  // Each line has its own file, as the mixer takes a file it's already playing to be a restart
  const file = path.join(folder, `${randomUUID()}.wav`);
  try {
    writeFileSync(file, await lineAudio(text, voice, effect, pacing(guildId), cancel.signal, trace));
    cancel.signal.throwIfAborted();
    trace.step('making');
    const heard = () => {
      trace.step('starting');
      trace.end();
    };
    // At full gain: the speech volume is the group's, so moving it changes a line already being said
    await new Promise<void>((finished, failed) => {
      play(channel, file, 1, finished, { group: 'speech', label: text, onHeard: heard })
        .then((problem) => {
          started(problem);
          if (problem) finished();
          else {
            // Only for Stats: a line that's playing carries on if it can't be written down
            try {
              insertLine.run(guildId, Date.now(), who, voice.id, text.length, kind, effect?.id ?? null);
            } catch (err) {
              console.error('Couldn’t note a line for Stats:', err);
            }
          }
        })
        .catch(failed);
    });
  } catch (err) {
    if (!cancel.signal.aborted) {
      console.error(`Couldn’t say a line in server ${guildId}:`, err);
      perf.count('speech_failures_total');
    }
    started(cancel.signal.aborted ? STOPPED : UNAVAILABLE);
  } finally {
    rmSync(file, { force: true });
  }
}

async function run(queue: Queue) {
  if (queue.running) return;
  queue.running = true;
  // One at a time, as two voices at once can't be understood
  for (let line = queue.lines.shift(); line; line = queue.lines.shift()) await sayLine(queue, line);
  queue.running = false;
}

function stopLines(guildId: string) {
  const queue = queues.get(guildId);
  if (!queue) return;
  for (const line of queue.lines.splice(0)) line.started(STOPPED);
  queue.cancel?.abort();
}

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

/** Why this can't be made into speech, or null if it can. `length` is what counts toward the longest line */
function speechProblem(guild: Guild, text: string, length = text.length): string | null {
  if (!config.voiceUrl) return 'Text to speech isn’t set up on this bot. It needs VOICE_URL.';
  if (!setting(guild.id, 'tts')) return 'Text to speech is off in this server.';
  if (!hasWords(text)) return 'There’s nothing in that to read out.';
  const longest = setting(guild.id, 'ttsMaxChars');
  return length > longest ? `That’s ${length} characters, and the limit here is ${longest}.` : null;
}

/** Why this can't be said right now, or null if it can */
function sayProblem(guild: Guild, text: string, who: string): string | null {
  const problem = speechProblem(guild, text);
  if (problem) return problem;
  const left = (lastLine.get(`${guild.id}:${who}`) ?? -Infinity) + setting(guild.id, 'ttsCooldownSec') * 1000 - Date.now();
  if (left > 0) return `Wait ${plural(Math.ceil(left / 1000), 'more second')} first.`;
  return queueFor(guild.id).lines.length >= MOST_WAITING ? `There are already ${MOST_WAITING} lines waiting. Try again in a moment.` : null;
}

/**
 * Says something in a channel, after any lines ahead of it. Returns null once it's started, or why it couldn't. `who` is
 * a user id, or who on the web UI (see activity.ts). An effect not given is the server's default, or NO_EFFECT for none
 */
export async function say(channel: VoiceBasedChannel, typed: string, voiceId: string | undefined, who: string, effectId?: string): Promise<string | null> {
  const { guild } = channel;
  const line = wouldSay(guild, typed, voiceId, who, effectId);
  if (typeof line === 'string') return line;
  const { text, voice, effect } = line;
  lastLine.set(`${guild.id}:${who}`, Date.now());

  const failed = await queueLine(channel, text, voice, effect, who, 'say');
  if (!failed) logActivity(guild.id, who, `Said “${text.length > LOGGED_CHARS ? `${text.slice(0, LOGGED_CHARS).trimEnd()}…` : text}” in <#${channel.id}>`);
  return failed;
}

/**
 * What say would say, in which voice and effect, without saying it, for an answer tried in the web UI. Why it couldn't,
 * as say would put it, otherwise
 */
export function wouldSay(guild: Guild, typed: string, voiceId: string | undefined, who: string, effectId?: string): SpeechLine | string {
  const line = lineFor(guild, typed, voiceId, effectId);
  return typeof line === 'string' ? line : (sayProblem(guild, line.text, who) ?? line);
}

interface SpeechLine {
  text: string;
  voice: Voice;
  effect: Effect | null;
}

/** The words to read out and the voice and effect picked, as say takes them, or why they can't be picked */
function lineFor(guild: Guild, typed: string, voiceId: string | undefined, effectId: string | undefined): SpeechLine | string {
  const voice = voiceId === undefined ? serverVoice(guild.id) : voiceCalled(voiceId);
  if (!voice) return 'Pick a voice from the list.';
  const named = effectId === undefined || effectId === NO_EFFECT ? effectId : effectCalled(effectId)?.id;
  if (effectId !== undefined && !named) return 'Pick an effect from the list.';
  return { text: speechFor(guild, typed), voice, effect: serverEffect(guild.id, named, voiceId) };
}

/** Why a line can't be kept as a sound, for the page to show */
export class SpeechProblem extends Error {}

/**
 * A line as audio to keep on the soundboard, in the voice and effect picked as say takes them, with the line it read and
 * the voice and effect it was in. One said or heard in the last half hour is the same audio, kept. One that has to be
 * made counts as a preview, so this can't make speech faster than previews can. Throws a SpeechProblem, a TooSoon, or
 * the voice container being down
 */
export async function speechSound(guild: Guild, typed: string, voiceId: string | undefined, effectId: string | undefined): Promise<SpeechLine & { audio: Buffer }> {
  const line = lineFor(guild, typed, voiceId, effectId);
  // As typed or as read, whichever is shorter: a Chat answer was measured as typed, and a line said as read
  const problem = typeof line === 'string' ? line : speechProblem(guild, line.text, Math.min(typed.trim().length, line.text.length));
  if (problem || typeof line === 'string') throw new SpeechProblem(problem ?? '');
  const paced = pacing(guild.id);
  if (!isKept(line.text, line.voice, line.effect, paced)) notePreview(guild.id);
  return { ...line, audio: await lineAudio(line.text, line.voice, line.effect, paced, new AbortController().signal) };
}

/**
 * The voice and effect the bot says its own lines in: its profile's (or `profile`'s, for one tried in the web UI), or the
 * server's default for what the profile leaves to the server, and for a voice that's gone or still downloading
 */
export function ownSpeech(guildId: string, profile: Profile = activeProfile(guildId)): { voice: Voice; effect: Effect | null } {
  return { voice: serverVoice(guildId, profile.voice ?? undefined), effect: serverEffect(guildId, profile.effect ?? undefined, profile.voice) };
}

/**
 * Says a line nobody typed (an answer, an announcement or a greeting), in the bot's own voice and effect. Returns null once
 * it's started, or why it couldn't
 */
export function sayOut(channel: VoiceBasedChannel, line: string): Promise<string | null> {
  const { guild } = channel;
  const text = speechFor(guild, line);
  if (!config.voiceUrl || !setting(guild.id, 'tts') || !hasWords(text)) return Promise.resolve('Nothing to say.');
  if (queueFor(guild.id).lines.length >= MOST_WAITING) return Promise.resolve('Too many lines waiting.');
  const { voice, effect } = ownSpeech(guild.id);
  return queueLine(channel, text, voice, effect, null, 'announcement');
}

/** Whether the bot is in another voice channel, which speaking here would take it, and any music, away from */
export function busyElsewhere(channel: VoiceBasedChannel) {
  const botChannel = getVoiceConnection(channel.guild.id)?.joinConfig.channelId;
  return !!botChannel && botChannel !== channel.id;
}

/** Says an announcement to the people in a channel, unless that means leaving people in another */

export async function announceAloud(channel: VoiceBasedChannel, line: string, key: 'ttsNightReminders' | 'ttsHopOn') {
  const { guild } = channel;
  if (!setting(guild.id, key) || !humansIn(channel).length || busyElsewhere(channel)) return;
  const problem = await sayOut(channel, line);
  if (problem && problem !== STOPPED) console.error(`Couldn’t say an announcement in server ${guild.id}: ${problem}`);
}

/** What to say when someone joins voice, or null for nothing */
function greetingFor(member: GuildMember): string | null {
  const { guild } = member;
  if (!config.voiceUrl || !setting(guild.id, 'tts') || !setting(guild.id, 'ttsGreet')) return null;
  const name = [member.displayName, member.user.username].find((n) => hasWords(speechFor(guild, n)));
  return name ? setting(guild.id, 'ttsGreeting').replaceAll('{name}', () => name) : null;
}

/** A line to say again, in whichever voice is picked when it's said */
export interface Phrase {
  id: number;
  text: string;
}

export const phrases = (guildId: string) => db.prepare('SELECT id, text FROM saved_phrases WHERE guild_id = ? ORDER BY id').all(guildId) as unknown as Phrase[];

/** Keeps a line to say again. Returns null on success or the reason it couldn't */
export function savePhrase(guild: Guild, typed: string): string | null {
  const text = typed.trim().replace(/\s+/g, ' ');
  const spoken = speechFor(guild, text);
  if (!hasWords(spoken)) return 'There’s nothing in that to read out.';
  const longest = setting(guild.id, 'ttsMaxChars');
  if (spoken.length > longest) return `That’s ${spoken.length} characters, and the limit here is ${longest}.`;
  const saved = phrases(guild.id);
  if (saved.some((p) => p.text === text)) return null;
  if (saved.length >= MOST_PHRASES) return `You can keep ${MOST_PHRASES} lines. Remove one first.`;
  // Lines used to keep the voice they were saved in. The column stays, as the table can't change shape, but nothing reads it
  db.prepare("INSERT INTO saved_phrases (guild_id, text, voice) VALUES (?, ?, '')").run(guild.id, text);
  feeds.speech.changed(guild.id);
  return null;
}

export function removePhrase(guildId: string, id: number) {
  const removed = db.prepare('DELETE FROM saved_phrases WHERE guild_id = ? AND id = ?').run(guildId, id).changes > 0;
  if (removed) feeds.speech.changed(guildId);
  return removed;
}

function queueLine(channel: VoiceBasedChannel, text: string, voice: Voice, effect: Effect | null, who: string | null, kind: LineKind) {
  const queue = queueFor(channel.guild.id);
  const { promise, resolve } = Promise.withResolvers<string | null>();
  // The voice and how long it is, never the words
  const trace = new perf.Trace('speech_seconds', 'Speech', channel.guild.id, SLOW_SPEECH_S + (text.length / 1000) * SLOW_SPEECH_PER_1000_CHARS_S);
  Object.assign(trace.detail, { voice: voice.id, effect: effect?.id ?? null, characters: text.length, waitingAhead: queue.lines.length + (queue.running ? 1 : 0) });
  queue.lines.push({ channel, text, voice, effect, started: resolve, trace, who, kind });
  void run(queue);
  return promise;
}

/** Where to read out someone's message: wherever they are, or wherever people are listening */
function listeningChannel(message: Message<true>): VoiceBasedChannel | null {
  const { guild } = message;
  const open = (channel: VoiceBasedChannel | null | undefined) => (channel && channel.id !== guild.afkChannelId && humansIn(channel).length > 0 ? channel : null);
  const own = open(message.member?.voice.channel);
  if (own || setting(guild.id, 'ttsChannelWho') === 'voice') return own;
  const joined = guild.channels.cache.get(getVoiceConnection(guild.id)?.joinConfig.channelId ?? '');
  const current = open(joined?.isVoiceBased() ? joined : null);
  if (current) return current;
  const busy = [...guild.channels.cache.values()].flatMap((c) => (c.isVoiceBased() && open(c) ? [c] : []));
  return busy.sort((a, b) => humansIn(b).length - humansIn(a).length)[0] ?? null;
}

/** Reads out a message from the server's chosen channel, if it's something that can be said */
export async function readMessage(message: Message) {
  if (!message.inGuild() || message.author.bot || message.webhookId || message.system) return;
  const { guild, member, author } = message;
  if (!config.voiceUrl || !setting(guild.id, 'tts') || message.channelId !== idSetting(guild.id, 'ttsChannel')) return;
  if (!allowedToSpeak(guild.id, member)) return;
  // Asking the bot something in chat is talking to it, not to the people in voice
  if (await talksToBot(message)) return;

  const shown = sayable(message.content);
  const text = speechFor(guild, shown);
  if (!hasWords(speechFor(guild, shown.replace(LINK, ' '))) || text.length > setting(guild.id, 'ttsMaxChars')) return;
  const channel = listeningChannel(message);
  const voice = serverVoice(guild.id);
  if (!channel || queueFor(guild.id).lines.length >= MOST_WAITING) return;

  const last = lastReader.get(guild.id);
  const sameSpeaker = last?.id === author.id && Date.now() - last.at < SAME_SPEAKER_MS;
  lastReader.set(guild.id, { id: author.id, at: Date.now() });
  const problem = await queueLine(channel, sameSpeaker ? text : `${speechFor(guild, member?.displayName ?? author.displayName)} says, ${text}`, voice, serverEffect(guild.id), author.id, 'message');
  if (problem && problem !== STOPPED) console.error(`Couldn’t read a message out in server ${guild.id}: ${problem}`);
}

/** A message's text without what shouldn't be read out: saying a spoiler would ruin it, and nobody wants to hear code */
const sayable = (content: string) => content.replace(/\|\|[\s\S]*?\|\|/g, ' ').replace(/```[\s\S]*?```/g, ' ');

/**
 * Moves servers' picks of the old effect voices to the voice each was made on and the effect, which become their own
 * settings, and the lines said in them. An effect already picked is left as it is
 */
export function moveEffectVoices() {
  for (const [voiceKey, effectKey] of [
    ['ttsVoice', 'ttsEffect'],
    ['loopVoice', 'loopEffect'],
  ] as const) {
    const rows = db.prepare('SELECT guild_id, value FROM guild_settings WHERE key = ?').all(voiceKey) as { guild_id: string; value: string }[];
    for (const { guild_id: guildId, value } of rows) {
      const old = oldEffectVoice(value);
      if (!old || EFFECTS.every((e) => e.id !== value)) continue;
      setSetting(guildId, voiceKey, old.voice);
      if (storedSetting(guildId, effectKey) === undefined) setSetting(guildId, effectKey, old.effect);
    }
  }
  // And lines said in them, for Stats
  const moveLines = db.prepare('UPDATE speech_lines SET voice = ?, effect = ? WHERE voice = ? AND effect IS NULL');
  transaction(() => {
    for (const effect of EFFECTS) {
      const old = oldEffectVoice(effect.id);
      if (old) moveLines.run(old.voice, old.effect, effect.id);
    }
  });
}

/**
 * Whether someone may have the bot speak for them: with a role set, that takes the role or Manage Server. `perms` are
 * their permissions where they asked, when known
 */
function allowedToSpeak(guildId: string, member: GuildMember | null | undefined, perms: Readonly<PermissionsBitField> | undefined = member?.permissions) {
  const role = idSetting(guildId, 'ttsRole');
  return !role || !!perms?.has(PermissionFlagsBits.ManageGuild) || !!member?.roles.cache.has(role);
}

export const maySpeak = (member: GuildMember) => allowedToSpeak(member.guild.id, member);

/** With a role set, using this takes that role or Manage Server */
function canSay(i: { guildId: string; memberPermissions: Readonly<PermissionsBitField>; member: GuildMember }) {
  return allowedToSpeak(i.guildId, i.member, i.memberPermissions);
}

export const speak: Feature = {
  title: 'Text to speech',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('say')
        .setDescription('Have the bot say something in your voice channel')
        .addStringOption((o) => o.setName('text').setDescription('What to say').setMaxLength(LONGEST_TYPED))
        .addStringOption((o) =>
          o
            .setName('voice')
            .setDescription('Which voice (default: this server’s)')
            .setAutocomplete(true),
        )
        .addStringOption((o) => o.setName('effect').setDescription('An effect to say it through (default: this server’s)').setAutocomplete(true))
        .addStringOption((o) => o.setName('saved').setDescription('A saved line, instead of typing one').setAutocomplete(true)),
      async run(i) {
        if (!i.inCachedGuild()) return i.reply({ content: 'Use this in a server.', flags: MessageFlags.Ephemeral });
        if (!canSay(i)) {
          return i.reply({ content: `Only <@&${idSetting(i.guildId, 'ttsRole')}> and people with **Manage Server** can use this.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
        const channel = i.member.voice.channel;
        if (!channel) return i.reply({ content: 'Join a voice channel first.', flags: MessageFlags.Ephemeral });
        const typed = i.options.getString('text');
        const saved = i.options.getString('saved');
        const phrase = phrases(i.guildId).find((p) => String(p.id) === saved);
        const text = typed ?? phrase?.text;
        if (!text) return i.reply({ content: saved ? 'Pick a saved line from the list.' : 'Type something to say, or pick a saved line.', flags: MessageFlags.Ephemeral });
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const problem = await say(channel, text, i.options.getString('voice') ?? undefined, i.user.id, i.options.getString('effect') ?? undefined);
        return i.editReply(problem ?? 'Said it.');
      },
      async autocomplete(i) {
        const focused = i.options.getFocused(true);
        const search = focused.value.toLowerCase();
        // Searched rather than a fixed list, as Discord shows at most 25 choices
        if (focused.name === 'voice') {
          const matches = voices().filter((v) => v.name.toLowerCase().includes(search) || v.id.includes(search));
          return i.respond(matches.slice(0, 25).map((v) => ({ name: v.name, value: v.id })));
        }
        if (focused.name === 'effect') {
          const choices = [{ name: 'No effect', value: NO_EFFECT }, ...EFFECTS.map((e) => ({ name: e.name, value: e.id }))];
          return i.respond(choices.filter((c) => c.name.toLowerCase().includes(search) || c.value.includes(search)).slice(0, 25));
        }
        const matches = i.guildId ? phrases(i.guildId).filter((p) => p.text.toLowerCase().includes(search)) : [];
        return i.respond(matches.slice(0, 25).map((p) => ({ name: p.text.slice(0, 100), value: String(p.id) })));
      },
    },
  ],
  menus: [
    {
      data: new ContextMenuCommandBuilder().setName('Say this aloud').setType(ApplicationCommandType.Message).setContexts(InteractionContextType.Guild),
      about: 'On a message: reads it out in your voice channel, in the server’s voice, as /say would.',
      async run(i) {
        if (!i.isMessageContextMenuCommand() || !i.inCachedGuild()) return i.reply({ content: 'Use this in a server.', flags: MessageFlags.Ephemeral });
        if (!canSay(i)) {
          return i.reply({ content: `Only <@&${idSetting(i.guildId, 'ttsRole')}> and people with **Manage Server** can use this.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
        const channel = i.member.voice.channel;
        if (!channel) return i.reply({ content: 'Join a voice channel first.', flags: MessageFlags.Ephemeral });
        const message = i.targetMessage;
        const shown = sayable(message.content);
        if (!hasWords(speechFor(i.guild, shown.replace(LINK, ' ')))) return i.reply({ content: 'There’s nothing in that message to read out.', flags: MessageFlags.Ephemeral });
        // Someone else's words say whose they are, as reading the chat channel aloud does
        const line = message.author.id === i.user.id ? shown : `${message.member?.displayName ?? message.author.displayName} says, ${shown}`;
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const problem = await say(channel, line, undefined, i.user.id);
        return i.editReply(problem ?? 'Said it.');
      },
    },
  ],
  setup(client) {
    // The voice container keeps the added voices' models, from the list it's sent, and each is measured once it's there
    void syncVoices();
    moveEffectVoices();
    startTuning({ curves: CURVE_STRETCHES, busy: speechBusy, voices, effects: EFFECTS });
    onPlaybackStop(stopLines);
    setGreeter(greetingFor, sayOut);
    // Looping speech made with an effect's typical correction is made again once the pair is measured
    onGainMeasured((voiceKey, effectId) => {
      for (const guild of client.guilds.cache.values()) {
        if (!isLooping(guild.id) || !setting(guild.id, 'loopText')) continue;
        const voiceId = setting(guild.id, 'loopVoice') || setting(guild.id, 'ttsVoice');
        const effect = serverEffect(guild.id, setting(guild.id, 'loopEffect'), voiceId);
        if (effect?.id === effectId && soundKey(serverVoice(guild.id, voiceId)) === voiceKey) void refreshLoopRoom(guild).catch((err) => console.error('Refreshing the looping room failed:', err));
      }
    });
    setLoopSpeaker(speakToFile, (guild, voiceId, effectId) => {
      const voice = serverVoice(guild.id, voiceId);
      const effect = serverEffect(guild.id, effectId, voiceId);
      return [voice, effect?.id ?? null, effect && effectGain(voice, effect)];
    });
    client.on(Events.MessageCreate, (message) => void readMessage(message).catch((err) => console.error('Reading a message aloud failed:', err)));
  },
};
