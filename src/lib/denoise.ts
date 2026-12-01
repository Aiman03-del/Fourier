// RNNoise দিয়ে নয়েজ রিমুভাল (শুধু ব্রাউজারে চলে)

import { TARGET_SAMPLE_RATE } from "./audio";

export class DenoiseError extends Error {}

export type ProgressCb = (percent: number, label: string) => void;

// ডিলের কারণে শেষের অংশ কেটে না যাওয়ার জন্য ০.১ সেকেন্ড বাড়তি রেন্ডার করি
const TAIL = 4800;

/**
 * মনো ৪৮kHz AudioBuffer -> RNNoise-এ প্রসেস করা (wet) সিগন্যাল।
 * ফেরত আসা অ্যারে একটু পিছিয়ে থাকে; ডিলে estimateDelay দিয়ে মাপতে হবে।
 */
export async function runRnnoise(
  input: AudioBuffer,
  onProgress?: ProgressCb
): Promise<Float32Array> {
  if (typeof AudioWorkletNode === "undefined") {
    throw new DenoiseError("আপনার ব্রাউজার AudioWorklet সাপোর্ট করে না। Chrome বা Edge-এর নতুন ভার্সন ব্যবহার করুন।");
  }

  // ডায়নামিক ইমপোর্ট: প্যাকেজটি সার্ভারে লোড হলে ক্র্যাশ করবে, তাই এখানে (ব্রাউজারে) আনছি
  let lib: typeof import("@sapphi-red/web-noise-suppressor");
  try {
    lib = await import("@sapphi-red/web-noise-suppressor");
  } catch (e) {
    console.error(e);
    throw new DenoiseError("নয়েজ রিমুভাল লাইব্রেরি লোড করা যায়নি।");
  }

  // ১) wasm বাইনারি লোড (SIMD সাপোর্ট থাকলে দ্রুত ভার্সনটি নেয়)
  onProgress?.(0, "RNNoise মডেল লোড হচ্ছে...");
  let wasmBinary: ArrayBuffer;
  try {
    wasmBinary = await lib.loadRnnoise({
      url: "/rnnoise/rnnoise.wasm",
      simdUrl: "/rnnoise/rnnoise_simd.wasm",
    });
  } catch (e) {
    console.error(e);
    throw new DenoiseError("RNNoise wasm ফাইল লোড করা যায়নি। public/rnnoise ফোল্ডারে ফাইলগুলো আছে কিনা দেখুন।");
  }

  // ২) অফলাইন কনটেক্সট: রিয়েল-টাইমের চেয়ে অনেক দ্রুত রেন্ডার করে
  const length = input.length + TAIL;
  const offline = new OfflineAudioContext(1, length, TARGET_SAMPLE_RATE);

  try {
    await offline.audioWorklet.addModule("/rnnoise/workletProcessor.js");
  } catch (e) {
    console.error(e);
    throw new DenoiseError("ওয়ার্কলেট ফাইল লোড করা যায়নি (public/rnnoise/workletProcessor.js)।");
  }

  // ৩) নোড গ্রাফ: সোর্স -> RNNoise -> আউটপুট
  const source = offline.createBufferSource();
  source.buffer = input;
  // প্যাকেজের টাইপে AudioContext চাওয়া হয়েছে, কিন্তু রানটাইমে OfflineAudioContext-ও চলে
  // (AudioWorkletNode কনস্ট্রাক্টর BaseAudioContext নেয়), তাই শুধু টাইপ মানাতে cast করছি
  const node = new lib.RnnoiseWorkletNode(offline as unknown as AudioContext, {
    wasmBinary,
    maxChannels: 1,
  });
  source.connect(node);
  node.connect(offline.destination);
  source.start();

  // ৪) আসল প্রগ্রেস: রেন্ডার মাঝে মাঝে থামিয়ে (suspend) শতাংশ জানাই
  const seconds = length / TARGET_SAMPLE_RATE;
  if (seconds > 3) {
    const steps = 20;
    for (let i = 1; i < steps; i++) {
      offline
        .suspend((seconds * i) / steps)
        .then(() => {
          onProgress?.(Math.round((i / steps) * 100), "নয়েজ সরানো হচ্ছে...");
          return offline.resume();
        })
        .catch(() => {}); // প্রগ্রেস না দেখাতে পারলেও মূল কাজ চলবে
    }
  }

  onProgress?.(0, "নয়েজ সরানো হচ্ছে...");
  try {
    const rendered = await offline.startRendering();
    onProgress?.(100, "নয়েজ সরানো সম্পন্ন");
    return rendered.getChannelData(0);
  } catch (e) {
    console.error(e);
    throw new DenoiseError("নয়েজ রিমুভাল চলার সময় সমস্যা হয়েছে। ছোট ফাইল দিয়ে আবার চেষ্টা করুন।");
  }
}

/**
 * RNNoise আউটপুট আসল সিগন্যালের চেয়ে কত স্যাম্পল পিছিয়ে তা মাপে।
 * পদ্ধতি: সবচেয়ে জোরালো ১ সেকেন্ডের অংশে cross-correlation।
 */
export function estimateDelay(dry: Float32Array, wet: Float32Array, maxLag = 2400): number {
  const win = Math.min(TARGET_SAMPLE_RATE, dry.length);
  const block = Math.floor(TARGET_SAMPLE_RATE / 2);

  // সবচেয়ে জোরালো অংশ খুঁজি (নীরব অংশে মাপলে ভুল আসে)
  let start = 0;
  let bestEnergy = -1;
  for (let s = 0; s + win <= dry.length; s += block) {
    let e = 0;
    for (let i = 0; i < win; i += 8) e += dry[s + i] * dry[s + i];
    if (e > bestEnergy) {
      bestEnergy = e;
      start = s;
    }
  }

  // সব লাগের (lag) জন্য সম্পর্ক মাপি, সবচেয়ে বেশি যেটা সেটাই ডিলে
  let bestLag = 0;
  let bestCorr = -Infinity;
  for (let lag = 0; lag <= maxLag; lag++) {
    if (start + win + lag > wet.length) break;
    let corr = 0;
    for (let i = 0; i < win; i += 2) corr += dry[start + i] * wet[start + i + lag];
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  return bestLag;
}

/**
 * dry (আসল) ও wet (RNNoise) মিশিয়ে চূড়ান্ত সিগন্যাল বানায়।
 * strength: 0 = পুরো আসল, 1 = পুরো পরিষ্কার করা
 */
export function mixDryWet(
  dry: Float32Array,
  wet: Float32Array,
  delay: number,
  strength: number
): Float32Array {
  const out = new Float32Array(dry.length);
  const dryGain = 1 - strength;
  for (let i = 0; i < dry.length; i++) {
    out[i] = dry[i] * dryGain + (wet[i + delay] ?? 0) * strength;
  }
  return out;
}