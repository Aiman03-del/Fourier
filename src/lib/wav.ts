// 16-bit mono PCM WAV encoder with no external dependencies.

function writeString(view: DataView, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const dataSize = samples.length * 2; // 16-bit = 2 bytes.
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // --- WAV header (44 bytes) ---
  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size.
  view.setUint16(20, 1, true); // 1 = PCM.
  view.setUint16(22, 1, true); // Channel count = 1 (mono).
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate.
  view.setUint16(32, 2, true); // Block alignment.
  view.setUint16(34, 16, true); // Bit depth.
  writeString(view, 36, "data");
  view.setUint32(40, dataSize, true);

  // --- Samples: float (-1..1) -> int16, clamping values outside the range. ---
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}