// অডিও ডিকোড ও রূপান্তরের ফাংশন (শুধু ব্রাউজারে চলে)

export const TARGET_SAMPLE_RATE = 48000; // RNNoise-এর জন্য ৪৮kHz লাগে
export const MAX_DURATION_MIN = 60; // এর বেশি লম্বা হলে মেমরি সমস্যার কারণে বাদ

export type ProgressCb = (percent: number, label: string) => void;

// আমাদের নিজস্ব এরর, যার মেসেজ সরাসরি ইউজারকে দেখানো যায়
export class AudioDecodeError extends Error {}

// Safari-র পুরনো ভার্সনের জন্য webkitAudioContext ফলব্যাক
function createAudioContext(): AudioContext {
  const w = window as unknown as { webkitAudioContext?: typeof AudioContext };
  const AC = window.AudioContext || w.webkitAudioContext;
  if (!AC) {
    throw new AudioDecodeError("আপনার ব্রাউজার Web Audio সাপোর্ট করে না। Chrome বা Edge ব্যবহার করুন।");
  }
  return new AC();
}

/**
 * ফাইল -> মনো, ৪৮kHz AudioBuffer
 */
export async function decodeToMono48k(
  file: File,
  onProgress?: ProgressCb
): Promise<AudioBuffer> {
  // ১) ফাইল পড়া
  onProgress?.(5, "ফাইল পড়া হচ্ছে...");
  let arrayBuffer: ArrayBuffer;
  try {
    arrayBuffer = await file.arrayBuffer();
  } catch {
    throw new AudioDecodeError("ফাইলটি পড়া যায়নি। আবার চেষ্টা করুন।");
  }

  // ২) ডিকোড (ভিডিও ফাইল হলে অডিও ট্র্যাক বের করে আনে)
  onProgress?.(20, "অডিও ডিকোড হচ্ছে... (বড় ফাইলে সময় লাগতে পারে)");
  const ctx = createAudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer);
  } catch {
    throw new AudioDecodeError(
      "এই ফাইলের অডিও ডিকোড করা যায়নি। ফাইলটি নষ্ট হতে পারে, অথবা ব্রাউজার এই ফরম্যাট সাপোর্ট করে না (MP3, WAV, M4A, MP4 সাধারণত চলে)।"
    );
  } finally {
    ctx.close().catch(() => {}); // ডিকোডের পর এই কনটেক্সট আর লাগে না
  }

  // ৩) দৈর্ঘ্য যাচাই (খুব লম্বা হলে রিস্যাম্পলের আগেই থামাই)
  if (decoded.duration > MAX_DURATION_MIN * 60) {
    throw new AudioDecodeError(
      `অডিওটি অনেক লম্বা (${Math.round(decoded.duration / 60)} মিনিট)। সর্বোচ্চ ${MAX_DURATION_MIN} মিনিট পর্যন্ত সাপোর্ট করা হয়।`
    );
  }

  // ৪) মনো + ৪৮kHz রিস্যাম্পল
  // OfflineAudioContext-এর আউটপুট ১ চ্যানেল হলে ব্রাউজার নিজেই স্টেরিও/৫.১ কে মনোতে মিশিয়ে দেয়
  onProgress?.(60, "মনো ও ৪৮kHz-এ রূপান্তর হচ্ছে...");
  const outLength = Math.ceil((decoded.length * TARGET_SAMPLE_RATE) / decoded.sampleRate);
  const offline = new OfflineAudioContext(1, outLength, TARGET_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();

  let rendered: AudioBuffer;
  try {
    rendered = await offline.startRendering();
  } catch {
    throw new AudioDecodeError("রিস্যাম্পল করতে গিয়ে সমস্যা হয়েছে। সম্ভবত মেমরি কম। ছোট ফাইল দিয়ে চেষ্টা করুন।");
  }

  onProgress?.(100, "ডিকোড সম্পন্ন");
  return rendered;
}

// সেকেন্ডকে "মি:সে" ফরম্যাটে দেখায়
export function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}