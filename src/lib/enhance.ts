// Voice enhancement: filters + compression + loudness normalization + limiting.
// All processing runs in the browser on a 48 kHz mono signal.

import { TARGET_SAMPLE_RATE } from "./audio";
import { estimateDelay } from "./denoise";

// ---------- Settings types ----------
export type CompressionLevel = "off" | "light" | "medium" | "strong";

export type EnhanceSettings = {
  highpassHz: number; // Cuts frequencies below this range (60-150 Hz).
  presenceDb: number; // Boost at 3 kHz (0-5 dB).
  compression: CompressionLevel; // Reduces the difference between loud and quiet sections.
  targetLufs: number; // Target loudness.
};

export const DEFAULT_ENHANCE: EnhanceSettings = {
  highpassHz: 90,
  presenceDb: 2.5,
  compression: "medium",
  targetLufs: -14,
};

// Compressor settings for each compression level.
const COMPRESSION = {
  light: { threshold: -20, knee: 20, ratio: 2 },
  medium: { threshold: -24, knee: 20, ratio: 3 },
  strong: { threshold: -28, knee: 12, ratio: 5 },
} as const;

// ---------- Presets ----------
export type Preset = {
  id: string;
  label: string;
  desc: string;
  strength: number; // Noise reduction amount (0-100).
  settings: EnhanceSettings;
};

export const PRESETS: Preset[] = [
  {
    id: "balanced",
    label: "Balanced",
    desc: "For most recordings (default).",
    strength: 80,
    settings: { ...DEFAULT_ENHANCE },
  },
  {
    id: "podcast",
    label: "Podcast",
    desc: "Clear speech with consistent, comfortable volume.",
    strength: 80,
    settings: { highpassHz: 80, presenceDb: 2, compression: "medium", targetLufs: -16 },
  },
  {
    id: "social",
    label: "Video / Social",
    desc: "Loud and clear audio for YouTube and Facebook.",
    strength: 90,
    settings: { highpassHz: 100, presenceDb: 3, compression: "strong", targetLufs: -14 },
  },
  {
    id: "phone",
    label: "Phone Recording",
    desc: "For indoor phone recordings; reduces more noise.",
    strength: 90,
    settings: { highpassHz: 110, presenceDb: 1.5, compression: "medium", targetLufs: -16 },
  },
  {
    id: "natural",
    label: "Natural",
    desc: "Light processing that keeps the voice close to the original.",
    strength: 60,
    settings: { highpassHz: 70, presenceDb: 1, compression: "light", targetLufs: -16 },
  },
];

// Checks whether two settings match, to identify the active preset.
export function sameSettings(a: EnhanceSettings, b: EnhanceSettings): boolean {
  return (
    a.highpassHz === b.highpassHz &&
    a.presenceDb === b.presenceDb &&
    a.compression === b.compression &&
    a.targetLufs === b.targetLufs
  );
}

// ---------- Internal constants ----------
const PRESENCE_HZ = 3000; // Frequency used to improve speech clarity.
const CEILING = 0.891; // Limiter ceiling = -1 dBFS.
const MAX_BOOST_DB = 30; // Maximum boost for very quiet recordings.
const LIMITER_LOOKAHEAD = 240; // 5 ms at 48 kHz.
const PAD = 2400; // Extra render length to account for compressor latency.

export type EnhanceResult = {
  samples: Float32Array;
  loudnessBefore: number; // Before normalization (LUFS).
  loudnessAfter: number; // After limiting (LUFS).
  gainDb: number; // Applied gain.
};

// ---------- 1) Filters and compression (Web Audio, OfflineAudioContext) ----------
async function applyFilters(input: Float32Array, s: EnhanceSettings): Promise<Float32Array> {
  const n = input.length;
  const ctx = new OfflineAudioContext(1, n + PAD, TARGET_SAMPLE_RATE);

  const buffer = ctx.createBuffer(1, n, TARGET_SAMPLE_RATE);
  buffer.getChannelData(0).set(input);
  const source = ctx.createBufferSource();
  source.buffer = buffer;

  // High-pass filter removes low-frequency hum.
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = s.highpassHz;
  highpass.Q.value = 0.707;

  // Presence boost makes speech clearer (0 dB leaves the signal unchanged).
  const presence = ctx.createBiquadFilter();
  presence.type = "peaking";
  presence.frequency.value = PRESENCE_HZ;
  presence.Q.value = 1;
  presence.gain.value = s.presenceDb;

  source.connect(highpass);
  highpass.connect(presence);

  if (s.compression === "off") {
    // Bypass the compressor when compression is off; this adds no latency.
    presence.connect(ctx.destination);
    source.start();
    const rendered = await ctx.startRendering();
    return rendered.getChannelData(0).slice(0, n);
  }

  // The compressor reduces the difference between loud and quiet sections.
  const p = COMPRESSION[s.compression];
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = p.threshold;
  comp.knee.value = p.knee;
  comp.ratio.value = p.ratio;
  comp.attack.value = 0.01;
  comp.release.value = 0.25;
  presence.connect(comp);
  comp.connect(ctx.destination);
  source.start();

  const rendered = await ctx.startRendering();
  const out = rendered.getChannelData(0);

  // Measure and trim compressor latency to preserve the original duration and timing.
  const delay = estimateDelay(input, out, 1200);
  const trimmed = new Float32Array(n);
  for (let i = 0; i < n; i++) trimmed[i] = out[i + delay] ?? 0;
  return trimmed;
}

// ---------- 2) Loudness measurement (ITU-R BS.1770, mono, 48 kHz) ----------
// K-weighting: stage 1 = high shelf, stage 2 = high-pass (standard 48 kHz coefficients).
const K1_B = [1.53512485958697, -2.69169618940638, 1.19839281085285];
const K1_A = [1, -1.69065929318241, 0.73248077421585];
const K2_B = [1, -2, 1];
const K2_A = [1, -1.99004745483398, 0.99007225036621];

// Applies a biquad filter in place.
function biquad(buf: Float32Array, b: number[], a: number[]) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x0 = buf[i];
    const y0 = b[0] * x0 + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2;
    buf[i] = y0;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
  }
}

/** Returns integrated loudness (LUFS), or -Infinity for silence. */
export function measureLufs(samples: Float32Array): number {
  const k = new Float32Array(samples); // Work on a copy; preserve the input.
  biquad(k, K1_B, K1_A);
  biquad(k, K2_B, K2_A);

  const SUB = 4800; // 100 ms.
  const nSub = Math.floor(k.length / SUB);

  // For clips shorter than 400 ms, average the entire clip without gating.
  if (nSub < 4) {
    let e = 0;
    for (let i = 0; i < k.length; i++) e += k[i] * k[i];
    const ms = e / Math.max(1, k.length);
    return ms > 0 ? -0.691 + 10 * Math.log10(ms) : -Infinity;
  }

  // Calculate the energy of each 100 ms segment.
  const sub = new Float64Array(nSub);
  for (let j = 0; j < nSub; j++) {
    let e = 0;
    const base = j * SUB;
    for (let i = 0; i < SUB; i++) e += k[base + i] * k[base + i];
    sub[j] = e;
  }

  // Use 400 ms blocks with 75% overlap.
  const blocks: number[] = [];
  for (let j = 0; j + 4 <= nSub; j++) {
    blocks.push((sub[j] + sub[j + 1] + sub[j + 2] + sub[j + 3]) / (4 * SUB));
  }
  const toLufs = (ms: number) => -0.691 + 10 * Math.log10(ms);

  // Gate 1: discard blocks below -70 LUFS.
  const abs = blocks.filter((ms) => ms > 0 && toLufs(ms) > -70);
  if (abs.length === 0) return -Infinity;

  // Gate 2: discard blocks 10 LU below the mean to avoid counting pauses in speech.
  const absMean = abs.reduce((sum, v) => sum + v, 0) / abs.length;
  const relThreshold = toLufs(absMean) - 10;
  const rel = abs.filter((ms) => toLufs(ms) > relThreshold);
  if (rel.length === 0) return toLufs(absMean);

  return toLufs(rel.reduce((sum, v) => sum + v, 0) / rel.length);
}

// ---------- 3) Limiter (look-ahead, in place) ----------
// Smoothly reduces gain before peaks exceed the ceiling to prevent clipping.
function limit(x: Float32Array, ceiling: number) {
  const n = x.length;
  const N = LIMITER_LOOKAHEAD;

  // Calculate the gain required for each sample.
  const need = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.abs(x[i]);
    need[i] = a > ceiling ? ceiling / a : 1;
  }

  // Find the minimum gain across the next N samples (monotonic deque, O(n)).
  const m = new Float32Array(n);
  const cap = N + 2;
  const dq = new Int32Array(cap);
  let head = 0, size = 0;
  for (let i = n - 1; i >= 0; i--) {
    while (size > 0 && need[dq[(head + size - 1) % cap]] >= need[i]) size--;
    dq[(head + size) % cap] = i;
    size++;
    while (dq[head] > i + N - 1) {
      head = (head + 1) % cap;
      size--;
    }
    m[i] = need[dq[head]];
  }

  // Smooth the minimum gain over N samples so gain drops before a peak.
  let sum = (N - 1) + m[0]; // Assume a gain of 1.0 before the start of the file.
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      sum += m[i];
      const out = i - N;
      sum -= out < 0 ? 1 : m[out];
    }
    x[i] *= sum / N;
  }
}

// ---------- Main function ----------
export async function enhanceAudio(
  input: Float32Array,
  settings: EnhanceSettings = DEFAULT_ENHANCE
): Promise<EnhanceResult> {
  const samples = await applyFilters(input, settings);

  const before = measureLufs(samples);
  // There is nothing to normalize in a completely silent file.
  if (!isFinite(before)) {
    return { samples, loudnessBefore: before, loudnessAfter: before, gainDb: 0 };
  }

  const gainDb = Math.min(settings.targetLufs - before, MAX_BOOST_DB);
  const gain = Math.pow(10, gainDb / 20);
  for (let i = 0; i < samples.length; i++) samples[i] *= gain;

  limit(samples, CEILING);

  return {
    samples,
    loudnessBefore: before,
    loudnessAfter: measureLufs(samples),
    gainDb,
  };
}