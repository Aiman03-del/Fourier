// MP3 export, encoded in the browser with lamejs.
// Input is the 16-bit mono WAV produced by encodeWav() in ./wav.ts.

import { Mp3Encoder } from "@breezystack/lamejs";

const WAV_HEADER_BYTES = 44; // encodeWav() always writes a 44-byte header.
const FRAME = 1152; // Samples per MP3 frame.
const FRAMES_PER_CHUNK = 200; // About 5 seconds of 48 kHz audio between UI updates.

export type Mp3Bitrate = 128 | 192 | 320;

export async function wavToMp3(
  wav: Blob,
  kbps: Mp3Bitrate = 192,
  onProgress?: (ratio: number) => void
): Promise<Blob> {
  const buffer = await wav.arrayBuffer();
  const view = new DataView(buffer);
  const sampleRate = view.getUint32(24, true);
  const samples = new Int16Array(buffer, WAV_HEADER_BYTES, (buffer.byteLength - WAV_HEADER_BYTES) >> 1);

  const encoder = new Mp3Encoder(1, sampleRate, kbps);
  const parts: Uint8Array[] = [];
  const chunkSize = FRAME * FRAMES_PER_CHUNK;

  for (let i = 0; i < samples.length; i += chunkSize) {
    const out = encoder.encodeBuffer(samples.subarray(i, i + chunkSize));
    if (out.length > 0) parts.push(out);
    onProgress?.(Math.min(1, (i + chunkSize) / samples.length));
    // Yield to the browser so the page stays responsive on long files.
    await new Promise((r) => setTimeout(r, 0));
  }

  const tail = encoder.flush();
  if (tail.length > 0) parts.push(tail);

  return new Blob(parts as BlobPart[], { type: "audio/mpeg" });
}

// Rough output size in bytes for a given duration and bitrate.
export function estimateMp3Size(durationSec: number, kbps: Mp3Bitrate): number {
  return Math.round((durationSec * kbps * 1000) / 8);
}