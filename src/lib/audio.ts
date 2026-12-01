// Audio decoding and conversion functions (browser only).

export const TARGET_SAMPLE_RATE = 48000; // RNNoise requires 48 kHz.
export const MAX_DURATION_MIN = 60; // Longer files are rejected to avoid memory issues.

export type ProgressCb = (percent: number, label: string) => void;

// Custom error whose message can be shown directly to the user.
export class AudioDecodeError extends Error {}

// Fall back to webkitAudioContext for older Safari versions.
function createAudioContext(): AudioContext {
  const w = window as unknown as { webkitAudioContext?: typeof AudioContext };
  const AC = window.AudioContext || w.webkitAudioContext;
  if (!AC) {
    throw new AudioDecodeError("Your browser does not support Web Audio. Please use Chrome or Edge.");
  }
  return new AC();
}

/**
 * Converts a file to a mono 48 kHz AudioBuffer.
 */
export async function decodeToMono48k(
  file: File,
  onProgress?: ProgressCb
): Promise<AudioBuffer> {
  // 1) Read the file.
  onProgress?.(5, "Reading file...");
  let arrayBuffer: ArrayBuffer;
  try {
    arrayBuffer = await file.arrayBuffer();
  } catch {
    throw new AudioDecodeError("Could not read the file. Please try again.");
  }

  // 2) Decode the file (extract the audio track from video files).
  onProgress?.(20, "Decoding audio... (large files may take longer)");
  const ctx = createAudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer);
  } catch {
    throw new AudioDecodeError(
      "Could not decode audio from this file. It may be corrupted, or your browser may not support this format (MP3, WAV, M4A, and MP4 are usually supported)."
    );
  } finally {
    ctx.close().catch(() => {}); // This context is no longer needed after decoding.
  }

  // 3) Check duration and stop before resampling if the file is too long.
  if (decoded.duration > MAX_DURATION_MIN * 60) {
    throw new AudioDecodeError(
      `This audio is too long (${Math.round(decoded.duration / 60)} minutes). The maximum supported duration is ${MAX_DURATION_MIN} minutes.`
    );
  }

  // 4) Convert to mono and resample to 48 kHz.
  // With a single output channel, the browser downmixes stereo and 5.1 audio to mono.
  onProgress?.(60, "Converting to mono and 48 kHz...");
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
    throw new AudioDecodeError("Could not resample the audio. There may not be enough memory; try a smaller file.");
  }

  onProgress?.(100, "Decoding complete.");
  return rendered;
}

// Formats seconds as m:ss.
export function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}