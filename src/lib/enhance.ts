// ভয়েস এনহান্সমেন্ট: ফিল্টার + কম্প্রেসার + লাউডনেস নরমালাইজ + লিমিটার
// সব কাজ ব্রাউজারে, ৪৮kHz মনো সিগন্যালের উপর।

import { TARGET_SAMPLE_RATE } from "./audio";
import { estimateDelay } from "./denoise";

// ---------- সেটিংসের ধরন ----------
export type CompressionLevel = "off" | "light" | "medium" | "strong";

export type EnhanceSettings = {
  highpassHz: number; // এর নিচের ফ্রিকোয়েন্সি কাটে (৬০-১৫০)
  presenceDb: number; // ৩kHz-এ বুস্ট (০-৫ dB)
  compression: CompressionLevel; // জোরে-আস্তের ব্যবধান কমানো
  targetLufs: number; // লক্ষ্য লাউডনেস
};

export const DEFAULT_ENHANCE: EnhanceSettings = {
  highpassHz: 90,
  presenceDb: 2.5,
  compression: "medium",
  targetLufs: -14,
};

// কম্প্রেশনের মাত্রা অনুযায়ী কম্প্রেসারের মান
const COMPRESSION = {
  light: { threshold: -20, knee: 20, ratio: 2 },
  medium: { threshold: -24, knee: 20, ratio: 3 },
  strong: { threshold: -28, knee: 12, ratio: 5 },
} as const;

// ---------- রেডিমেড প্রিসেট ----------
export type Preset = {
  id: string;
  label: string;
  desc: string;
  strength: number; // নয়েজ রিমুভালের মাত্রা (০-১০০)
  settings: EnhanceSettings;
};

export const PRESETS: Preset[] = [
  {
    id: "balanced",
    label: "সুষম",
    desc: "বেশিরভাগ রেকর্ডিংয়ের জন্য (ডিফল্ট)",
    strength: 80,
    settings: { ...DEFAULT_ENHANCE },
  },
  {
    id: "podcast",
    label: "পডকাস্ট",
    desc: "কথাবার্তা, সমান ও আরামদায়ক ভলিউম",
    strength: 80,
    settings: { highpassHz: 80, presenceDb: 2, compression: "medium", targetLufs: -16 },
  },
  {
    id: "social",
    label: "ভিডিও/সোশ্যাল",
    desc: "YouTube/Facebook-এর জন্য জোরালো ও স্পষ্ট",
    strength: 90,
    settings: { highpassHz: 100, presenceDb: 3, compression: "strong", targetLufs: -14 },
  },
  {
    id: "phone",
    label: "ফোন রেকর্ডিং",
    desc: "ফোনের মাইকে ঘরোয়া রেকর্ডিং, নয়েজ বেশি কমায়",
    strength: 90,
    settings: { highpassHz: 110, presenceDb: 1.5, compression: "medium", targetLufs: -16 },
  },
  {
    id: "natural",
    label: "প্রাকৃতিক",
    desc: "হালকা প্রসেস, কণ্ঠ আসলের কাছাকাছি",
    strength: 60,
    settings: { highpassHz: 70, presenceDb: 1, compression: "light", targetLufs: -16 },
  },
];

// দুটি সেটিং একই কিনা (কোন প্রিসেট সক্রিয় তা বোঝার জন্য)
export function sameSettings(a: EnhanceSettings, b: EnhanceSettings): boolean {
  return (
    a.highpassHz === b.highpassHz &&
    a.presenceDb === b.presenceDb &&
    a.compression === b.compression &&
    a.targetLufs === b.targetLufs
  );
}

// ---------- অভ্যন্তরীণ ধ্রুবক ----------
const PRESENCE_HZ = 3000; // স্পষ্টতার ফ্রিকোয়েন্সি
const CEILING = 0.891; // লিমিটারের সীমা = -1 dBFS
const MAX_BOOST_DB = 30; // খুব নিচু রেকর্ডিংয়ে সর্বোচ্চ কতটা বাড়ানো হবে
const LIMITER_LOOKAHEAD = 240; // ৫ ms (৪৮kHz-এ)
const PAD = 2400; // কম্প্রেসারের ডিলের জন্য বাড়তি রেন্ডার

export type EnhanceResult = {
  samples: Float32Array;
  loudnessBefore: number; // নরমালাইজের আগে (LUFS)
  loudnessAfter: number; // লিমিটারের পরে (LUFS)
  gainDb: number; // প্রয়োগ করা গেইন
};

// ---------- ১) ফিল্টার + কম্প্রেসার (Web Audio, OfflineAudioContext) ----------
async function applyFilters(input: Float32Array, s: EnhanceSettings): Promise<Float32Array> {
  const n = input.length;
  const ctx = new OfflineAudioContext(1, n + PAD, TARGET_SAMPLE_RATE);

  const buffer = ctx.createBuffer(1, n, TARGET_SAMPLE_RATE);
  buffer.getChannelData(0).set(input);
  const source = ctx.createBufferSource();
  source.buffer = buffer;

  // হাই-পাস: কম ফ্রিকোয়েন্সির গুনগুন কাটে
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = s.highpassHz;
  highpass.Q.value = 0.707;

  // প্রেজেন্স বুস্ট: কথা আরও স্পষ্ট শোনায় (০ dB হলে কোনো পরিবর্তন করে না)
  const presence = ctx.createBiquadFilter();
  presence.type = "peaking";
  presence.frequency.value = PRESENCE_HZ;
  presence.Q.value = 1;
  presence.gain.value = s.presenceDb;

  source.connect(highpass);
  highpass.connect(presence);

  if (s.compression === "off") {
    // কম্প্রেশন বন্ধ: সরাসরি আউটপুটে (ডিলে নেই)
    presence.connect(ctx.destination);
    source.start();
    const rendered = await ctx.startRendering();
    return rendered.getChannelData(0).slice(0, n);
  }

  // কম্প্রেসার: জোরে ও আস্তে অংশের ব্যবধান কমায়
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

  // কম্প্রেসারের ডিলে মেপে ছেঁটে ফেলি, যাতে দৈর্ঘ্য ও টাইমিং আসলের মতো থাকে
  const delay = estimateDelay(input, out, 1200);
  const trimmed = new Float32Array(n);
  for (let i = 0; i < n; i++) trimmed[i] = out[i + delay] ?? 0;
  return trimmed;
}

// ---------- ২) লাউডনেস মাপা (ITU-R BS.1770, মনো, ৪৮kHz) ----------
// K-weighting: ধাপ ১ = হাই-শেলফ, ধাপ ২ = হাই-পাস (৪৮kHz-এর স্ট্যান্ডার্ড কোএফিসিয়েন্ট)
const K1_B = [1.53512485958697, -2.69169618940638, 1.19839281085285];
const K1_A = [1, -1.69065929318241, 0.73248077421585];
const K2_B = [1, -2, 1];
const K2_A = [1, -1.99004745483398, 0.99007225036621];

// একটি biquad ফিল্টার (in-place চলে)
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

/** ইন্টিগ্রেটেড লাউডনেস (LUFS); সম্পূর্ণ নীরব হলে -Infinity */
export function measureLufs(samples: Float32Array): number {
  const k = new Float32Array(samples); // কপি, আসল বদলাবে না
  biquad(k, K1_B, K1_A);
  biquad(k, K2_B, K2_A);

  const SUB = 4800; // ১০০ ms
  const nSub = Math.floor(k.length / SUB);

  // খুব ছোট ক্লিপ (৪০০ ms-এর কম): গেটিং ছাড়া পুরোটার গড়
  if (nSub < 4) {
    let e = 0;
    for (let i = 0; i < k.length; i++) e += k[i] * k[i];
    const ms = e / Math.max(1, k.length);
    return ms > 0 ? -0.691 + 10 * Math.log10(ms) : -Infinity;
  }

  // প্রতি ১০০ ms-এর শক্তি
  const sub = new Float64Array(nSub);
  for (let j = 0; j < nSub; j++) {
    let e = 0;
    const base = j * SUB;
    for (let i = 0; i < SUB; i++) e += k[base + i] * k[base + i];
    sub[j] = e;
  }

  // ৪০০ ms ব্লক (৭৫% ওভারল্যাপ)
  const blocks: number[] = [];
  for (let j = 0; j + 4 <= nSub; j++) {
    blocks.push((sub[j] + sub[j + 1] + sub[j + 2] + sub[j + 3]) / (4 * SUB));
  }
  const toLufs = (ms: number) => -0.691 + 10 * Math.log10(ms);

  // গেট ১: -70 LUFS-এর নিচের ব্লক বাদ
  const abs = blocks.filter((ms) => ms > 0 && toLufs(ms) > -70);
  if (abs.length === 0) return -Infinity;

  // গেট ২: গড়ের চেয়ে ১০ LU নিচের ব্লক বাদ (কথার ফাঁকের নীরবতা এড়াতে)
  const absMean = abs.reduce((sum, v) => sum + v, 0) / abs.length;
  const relThreshold = toLufs(absMean) - 10;
  const rel = abs.filter((ms) => toLufs(ms) > relThreshold);
  if (rel.length === 0) return toLufs(absMean);

  return toLufs(rel.reduce((sum, v) => sum + v, 0) / rel.length);
}

// ---------- ৩) লিমিটার (লুক-অ্যাহেড, in-place) ----------
// পিক সীমা ছাড়ানোর আগেই গেইন নরমভাবে কমায়, তাই ক্লিপিংয়ের কড়কড়ে শব্দ হয় না
function limit(x: Float32Array, ceiling: number) {
  const n = x.length;
  const N = LIMITER_LOOKAHEAD;

  // প্রতি স্যাম্পলে কতটা গেইন লাগবে
  const need = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.abs(x[i]);
    need[i] = a > ceiling ? ceiling / a : 1;
  }

  // সামনের N স্যাম্পলের মধ্যে ন্যূনতম গেইন (monotonic deque, O(n))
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

  // ন্যূনতম গেইনকে N স্যাম্পলে গড় করে মসৃণ করি (পিকের আগেই গেইন নেমে যায়)
  let sum = (N - 1) + m[0]; // ফাইলের আগের অংশকে ১.০ ধরি
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      sum += m[i];
      const out = i - N;
      sum -= out < 0 ? 1 : m[out];
    }
    x[i] *= sum / N;
  }
}

// ---------- মূল ফাংশন ----------
export async function enhanceAudio(
  input: Float32Array,
  settings: EnhanceSettings = DEFAULT_ENHANCE
): Promise<EnhanceResult> {
  const samples = await applyFilters(input, settings);

  const before = measureLufs(samples);
  // সম্পূর্ণ নীরব ফাইলে নরমালাইজ করার কিছু নেই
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