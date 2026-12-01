// Noise reduction with RNNoise (browser only).

import { TARGET_SAMPLE_RATE } from "./audio";

export class DenoiseError extends Error {}

export type ProgressCb = (percent: number, label: string) => void;

// Render an extra 0.1 seconds to prevent latency from cutting off the end.
const TAIL = 4800;

/**
 * Processes a mono 48 kHz AudioBuffer with RNNoise and returns the wet signal.
 * The returned array has some latency; measure it with estimateDelay.
 */
export async function runRnnoise(
  input: AudioBuffer,
  onProgress?: ProgressCb
): Promise<Float32Array> {
  if (typeof AudioWorkletNode === "undefined") {
    throw new DenoiseError("Your browser does not support AudioWorklet. Please use a recent version of Chrome or Edge.");
  }

  // Import dynamically to avoid loading this browser-only package on the server.
  let lib: typeof import("@sapphi-red/web-noise-suppressor");
  try {
    lib = await import("@sapphi-red/web-noise-suppressor");
  } catch (e) {
    console.error(e);
    throw new DenoiseError("Could not load the noise reduction library.");
  }

  // 1) Load the WASM binary, using the faster SIMD version when supported.
  onProgress?.(0, "Loading RNNoise model...");
  let wasmBinary: ArrayBuffer;
  try {
    wasmBinary = await lib.loadRnnoise({
      url: "/rnnoise/rnnoise.wasm",
      simdUrl: "/rnnoise/rnnoise_simd.wasm",
    });
  } catch (e) {
    console.error(e);
    throw new DenoiseError("Could not load the RNNoise WASM file. Check that the files are in the public/rnnoise folder.");
  }

  // 2) Offline context renders much faster than real time.
  const length = input.length + TAIL;
  const offline = new OfflineAudioContext(1, length, TARGET_SAMPLE_RATE);

  try {
    await offline.audioWorklet.addModule("/rnnoise/workletProcessor.js");
  } catch (e) {
    console.error(e);
    throw new DenoiseError("Could not load the worklet file (public/rnnoise/workletProcessor.js).");
  }

  // 3) Node graph: source -> RNNoise -> output.
  const source = offline.createBufferSource();
  source.buffer = input;
  // The package type requires AudioContext, but OfflineAudioContext works at runtime.
  // AudioWorkletNode accepts BaseAudioContext, so this cast only satisfies the package type.
  const node = new lib.RnnoiseWorkletNode(offline as unknown as AudioContext, {
    wasmBinary,
    maxChannels: 1,
  });
  source.connect(node);
  node.connect(offline.destination);
  source.start();

  // 4) Report actual progress by periodically suspending the render.
  const seconds = length / TARGET_SAMPLE_RATE;
  if (seconds > 3) {
    const steps = 20;
    for (let i = 1; i < steps; i++) {
      offline
        .suspend((seconds * i) / steps)
        .then(() => {
          onProgress?.(Math.round((i / steps) * 100), "Removing noise...");
          return offline.resume();
        })
        .catch(() => {}); // Continue processing even if progress cannot be reported.
    }
  }

  onProgress?.(0, "Removing noise...");
  try {
    const rendered = await offline.startRendering();
    onProgress?.(100, "Noise reduction complete.");
    return rendered.getChannelData(0);
  } catch (e) {
    console.error(e);
    throw new DenoiseError("Noise reduction failed. Please try again with a smaller file.");
  }
}

/**
 * Measures how many samples the RNNoise output lags behind the original signal.
 * Uses cross-correlation over the loudest one-second segment.
 */
export function estimateDelay(dry: Float32Array, wet: Float32Array, maxLag = 2400): number {
  const win = Math.min(TARGET_SAMPLE_RATE, dry.length);
  const block = Math.floor(TARGET_SAMPLE_RATE / 2);

  // Find the loudest segment; measuring silence can produce incorrect results.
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

  // Measure correlation at each lag; the highest correlation identifies the delay.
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
 * Mixes the dry (original) and wet (RNNoise) signals.
 * strength: 0 = entirely original, 1 = entirely noise-reduced.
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