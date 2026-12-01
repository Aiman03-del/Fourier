// ১৬-বিট মনো PCM WAV এনকোডার (কোনো বাইরের প্যাকেজ ছাড়া)

function writeString(view: DataView, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const dataSize = samples.length * 2; // ১৬-বিট = ২ বাইট
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // --- WAV হেডার (৪৪ বাইট) ---
  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true); // fmt অংশের সাইজ
  view.setUint16(20, 1, true); // ১ = PCM
  view.setUint16(22, 1, true); // চ্যানেল = ১ (মনো)
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // বাইট রেট
  view.setUint16(32, 2, true); // ব্লক অ্যালাইন
  view.setUint16(34, 16, true); // বিট ডেপথ
  writeString(view, 36, "data");
  view.setUint32(40, dataSize, true);

  // --- স্যাম্পল: float (-1..1) -> int16, সীমার বাইরে গেলে ছেঁটে দিই ---
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}