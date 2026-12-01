// তরঙ্গ আঁকার জন্য অডিওকে ছোট ছোট অংশে ভেঙে প্রতি অংশের সর্বোচ্চ উচ্চতা বের করে

export function computePeaks(samples: Float32Array, bins = 1000): Float32Array {
  const out = new Float32Array(bins);
  const step = samples.length / bins;
  for (let b = 0; b < bins; b++) {
    const start = Math.floor(b * step);
    const end = Math.max(start + 1, Math.floor((b + 1) * step));
    let m = 0;
    for (let i = start; i < end && i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > m) m = a;
    }
    out[b] = m;
  }
  return out;
}