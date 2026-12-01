"use client"; // This component runs only in the browser (no SSR).

import { useEffect, useRef, useState } from "react";
import ABPlayer from "@/components/ABPlayer";
import { AudioDecodeError, decodeToMono48k, formatDuration } from "@/lib/audio";
import { DenoiseError, estimateDelay, mixDryWet, runRnnoise } from "@/lib/denoise";
import {
  DEFAULT_ENHANCE,
  PRESETS,
  enhanceAudio,
  sameSettings,
  type CompressionLevel,
  type EnhanceSettings,
  type Preset,
} from "@/lib/enhance";
import { computePeaks } from "@/lib/peaks";
import { encodeWav } from "@/lib/wav";

// ---------- Settings ----------
const MAX_SIZE_MB = 100;
const WARN_SIZE_MB = 30;
const WARN_DURATION_MIN = 10;
const ALLOWED_EXT = [
  "mp3", "wav", "m4a", "aac", "ogg", "opus", "flac", "weba",
  "mp4", "mov", "webm", "mkv", "m4v", "3gp",
];

type Status = "idle" | "processing" | "done" | "error";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isAllowedFile(file: File): boolean {
  if (file.type.startsWith("audio/") || file.type.startsWith("video/")) return true;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return ALLOWED_EXT.includes(ext);
}

// A compact button group for selecting one option.
function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  disabled,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div
      className="grid gap-1"
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={`rounded-md border px-1.5 py-1.5 text-xs transition disabled:opacity-50 ${
            o.value === value
              ? "border-blue-600 bg-blue-600 text-white"
              : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export default function VoiceCleaner() {
  const [file, setFile] = useState<File | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [progress, setProgress] = useState(0);
  const [stageLabel, setStageLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const [strength, setStrength] = useState(80); // Noise reduction amount (0-100).
  const [enhance, setEnhance] = useState(true); // Whether enhancement is enabled.
  const [settings, setSettings] = useState<EnhanceSettings>({ ...DEFAULT_ENHANCE });
  const [panelOpen, setPanelOpen] = useState(false); // Whether the panel is open on mobile.

  const [enhInfo, setEnhInfo] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null); // URL for the processed audio.
  const [origUrl, setOrigUrl] = useState<string | null>(null); // URL for the decoded mono original.
  const [outSize, setOutSize] = useState(0); // Output WAV size in bytes.
  const [beforePeaks, setBeforePeaks] = useState<Float32Array | null>(null); // Original waveform data.
  const [afterPeaks, setAfterPeaks] = useState<Float32Array | null>(null);
  const [clipDuration, setClipDuration] = useState(0); // Audio duration in seconds.
  const [wetVersion, setWetVersion] = useState(0); // Incremented after each processing run.

  const inputRef = useRef<HTMLInputElement>(null);
  const decodedRef = useRef<AudioBuffer | null>(null); // Original (dry) mono 48 kHz audio.
  const wetRef = useRef<{ wet: Float32Array; delay: number } | null>(null); // RNNoise output.
  const previewUrlRef = useRef<string | null>(null); // Keep the URL to prevent memory leaks.
  const origUrlRef = useRef<string | null>(null);

  function update<K extends keyof EnhanceSettings>(key: K, value: EnhanceSettings[K]) {
    setSettings((s) => ({ ...s, [key]: value }));
  }

  function applyPreset(p: Preset) {
    setStrength(p.strength);
    setSettings({ ...p.settings });
    setEnhance(true);
  }

  function resetSettings() {
    applyPreset(PRESETS[0]);
  }

  const activePreset = enhance
    ? PRESETS.find((p) => p.strength === strength && sameSettings(p.settings, settings))
    : undefined;

  // Revoke the processed audio URL.
  function clearPreview() {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewUrl(null);
    setAfterPeaks(null);
    setEnhInfo(null);
    setRendering(false);
    setOutSize(0);
  }

  // Revoke the original audio URL.
  function clearOriginal() {
    if (origUrlRef.current) {
      URL.revokeObjectURL(origUrlRef.current);
      origUrlRef.current = null;
    }
    setOrigUrl(null);
    setBeforePeaks(null);
    setClipDuration(0);
  }

  // Revoke both URLs when the page is closed.
  useEffect(() => {
    return () => {
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      if (origUrlRef.current) URL.revokeObjectURL(origUrlRef.current);
    };
  }, []);

  // Rebuild the final audio when settings change or a new processing run completes.
  // RNNoise is not rerun; only mixing and enhancement are repeated.
  useEffect(() => {
    if (wetVersion === 0) return;
    let cancelled = false; // Discard the result if settings change again.

    const timer = setTimeout(async () => {
      const dryBuf = decodedRef.current;
      const w = wetRef.current;
      if (!dryBuf || !w) return;

      setRendering(true);
      try {
        const mixed = mixDryWet(dryBuf.getChannelData(0), w.wet, w.delay, strength / 100);

        let out = mixed;
        let note: string | null = null;
        if (enhance) {
          const r = await enhanceAudio(mixed, settings);
          out = r.samples;
          note = isFinite(r.loudnessBefore)
            ? `Loudness: ${r.loudnessBefore.toFixed(1)} → ${r.loudnessAfter.toFixed(1)} LUFS (target ${settings.targetLufs}), gain ${r.gainDb >= 0 ? "+" : ""}${r.gainDb.toFixed(1)} dB`
            : "Audio is nearly silent, so loudness was not adjusted.";
        }
        if (cancelled) return;

        const blob = encodeWav(out, dryBuf.sampleRate);
        const url = URL.createObjectURL(blob);

        if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current); // Revoke the previous URL.
        previewUrlRef.current = url;
        setPreviewUrl(url);
        setAfterPeaks(computePeaks(out)); // Calculate the output waveform.
        setOutSize(blob.size);
        setEnhInfo(note);
        setError(null);
      } catch (e) {
        console.error(e);
        if (!cancelled) setError("Audio enhancement failed. Turn off enhancement and try again.");
      } finally {
        if (!cancelled) setRendering(false);
      }
    }, 250); // Debounce slider changes.

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [strength, enhance, settings, wetVersion]);

  function handleFile(f: File | undefined | null) {
    if (!f) return;
    setError(null);
    setWarning(null);
    setInfo(null);
    setProgress(0);
    setStatus("idle");
    decodedRef.current = null;
    wetRef.current = null;
    setWetVersion(0);
    clearPreview();
    clearOriginal();

    if (!isAllowedFile(f)) {
      setFile(null);
      setError("This file type is not supported. Please choose an audio or video file.");
      return;
    }
    if (f.size > MAX_SIZE_MB * 1024 * 1024) {
      setFile(null);
      setError(`This file is too large (${formatSize(f.size)}). The maximum size is ${MAX_SIZE_MB} MB.`);
      return;
    }
    if (f.size > WARN_SIZE_MB * 1024 * 1024) {
      setWarning(
        "This large file may take longer to process and could cause issues on devices with limited memory. Do not close this tab while processing."
      );
    }
    setFile(f);
  }

  function onDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    handleFile(e.dataTransfer.files?.[0]);
  }

  // ---------- Main processing: decode (0-30%) -> RNNoise (30-95%) -> align ----------
  async function handleProcess() {
    if (!file) return;
    setError(null);
    setInfo(null);
    setStatus("processing");
    setProgress(0);
    clearPreview();
    clearOriginal();
    wetRef.current = null;

    try {
      const buffer = await decodeToMono48k(file, (p, label) => {
        setProgress(Math.round(p * 0.3));
        setStageLabel(label);
      });
      decodedRef.current = buffer;

      // Create a WAV from the decoded mono audio for the "Before" player.
      // This keeps both versions the same length and also works for video files.
      const dry = buffer.getChannelData(0);
      const dryUrl = URL.createObjectURL(encodeWav(dry, buffer.sampleRate));
      origUrlRef.current = dryUrl;
      setOrigUrl(dryUrl);
      setBeforePeaks(computePeaks(dry));
      setClipDuration(buffer.duration);

      if (buffer.duration > WARN_DURATION_MIN * 60) {
        setWarning(
          `This audio is ${formatDuration(buffer.duration)} minutes long and may take a while to process.`
        );
      }

      const wet = await runRnnoise(buffer, (p, label) => {
        setProgress(30 + Math.round(p * 0.65));
        setStageLabel(label);
      });

      setProgress(96);
      setStageLabel("Aligning signals...");
      await new Promise((r) => setTimeout(r, 0));
      const delay = estimateDelay(buffer.getChannelData(0), wet);

      wetRef.current = { wet, delay };
      setWetVersion((v) => v + 1); // Triggers the effect above to build the final audio.

      setProgress(100);
      setInfo(`Duration: ${formatDuration(buffer.duration)} | Processing complete.`);
      setStatus("done");
    } catch (err) {
      setStatus("error");
      setProgress(0);
      setError(
        err instanceof AudioDecodeError || err instanceof DenoiseError
          ? err.message
          : "Something unexpected happened. Refresh the page and try again."
      );
      console.error(err);
    }
  }

  function handleReset() {
    setFile(null);
    setStatus("idle");
    setProgress(0);
    setStageLabel("");
    setError(null);
    setWarning(null);
    setInfo(null);
    decodedRef.current = null;
    wetRef.current = null;
    setWetVersion(0);
    clearPreview();
    clearOriginal();
    if (inputRef.current) inputRef.current.value = "";
  }

  const busy = status === "processing";
  // Download filename: original-name-cleaned.wav.
  const downloadName = file ? `${file.name.replace(/\.[^.]+$/, "")}-cleaned.wav` : "cleaned.wav";
  const showResult = Boolean(origUrl) && (Boolean(previewUrl) || rendering);

  return (
    <div className="w-full max-w-4xl mx-auto grid gap-6 md:grid-cols-5">
      {/* ===== Settings panel (shown first on mobile) ===== */}
      <aside className="order-first md:order-none md:col-span-2 space-y-3">
        <button
          type="button"
          onClick={() => setPanelOpen((o) => !o)}
          className="md:hidden w-full rounded-lg border border-slate-300 bg-white px-4 py-3 text-sm font-medium text-slate-700 flex justify-between"
        >
          <span>⚙️ Settings (noise reduction and enhancement)</span>
          <span>{panelOpen ? "▲" : "▼"}</span>
        </button>

        <div
          className={`${panelOpen ? "block" : "hidden"} md:block rounded-xl bg-white border border-slate-200 p-4 space-y-5`}
        >
          {/* Presets */}
          <section>
            <h3 className="text-sm font-semibold text-slate-800 mb-2">Presets</h3>
            <div className="grid grid-cols-2 gap-1.5">
              {PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => applyPreset(p)}
                  title={p.desc}
                  className={`rounded-md border px-2 py-2 text-xs transition ${
                    activePreset?.id === p.id
                      ? "border-blue-600 bg-blue-50 text-blue-700 font-medium"
                      : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-slate-500 mt-2">
              {activePreset ? activePreset.desc : enhance ? "Custom settings" : "Enhancement is off"}
            </p>
          </section>

          {/* Noise reduction */}
          <section>
            <div className="flex justify-between text-sm">
              <label htmlFor="strength" className="font-semibold text-slate-800">
                Noise reduction
              </label>
              <span className="text-slate-600">{strength}%</span>
            </div>
            <input
              id="strength"
              type="range"
              min={0}
              max={100}
              step={5}
              value={strength}
              onChange={(e) => setStrength(Number(e.target.value))}
              className="w-full mt-2"
            />
            <p className="text-xs text-slate-500">
              Higher settings reduce more noise but may make voices sound robotic.
            </p>
          </section>

          {/* Enhancement */}
          <section className="space-y-4">
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={enhance}
                onChange={(e) => setEnhance(e.target.checked)}
                className="mt-1 h-4 w-4"
              />
              <span>
                <span className="block text-sm font-semibold text-slate-800">Voice enhancement</span>
                <span className="block text-xs text-slate-500">
                  Adjust the voice tone and volume with the controls below.
                </span>
              </span>
            </label>

            <div className={`space-y-4 ${enhance ? "" : "opacity-40 pointer-events-none"}`}>
              <div>
                <div className="flex justify-between text-sm">
                  <label htmlFor="hp" className="text-slate-700">Hum reduction (high-pass)</label>
                  <span className="text-slate-600">{settings.highpassHz} Hz</span>
                </div>
                <input
                  id="hp"
                  type="range"
                  min={60}
                  max={150}
                  step={5}
                  value={settings.highpassHz}
                  onChange={(e) => update("highpassHz", Number(e.target.value))}
                  className="w-full mt-1"
                />
                <p className="text-xs text-slate-500">Higher settings reduce low hum but may make voices sound thinner.</p>
              </div>

              <div>
                <div className="flex justify-between text-sm">
                  <label htmlFor="pr" className="text-slate-700">Speech clarity</label>
                  <span className="text-slate-600">+{settings.presenceDb.toFixed(1)} dB</span>
                </div>
                <input
                  id="pr"
                  type="range"
                  min={0}
                  max={5}
                  step={0.5}
                  value={settings.presenceDb}
                  onChange={(e) => update("presenceDb", Number(e.target.value))}
                  className="w-full mt-1"
                />
                <p className="text-xs text-slate-500">Higher settings make speech clearer but may sound harsh or sharp.</p>
              </div>

              <div>
                <p className="text-sm text-slate-700 mb-1">Volume consistency (compression)</p>
                <Segmented<CompressionLevel>
                  options={[
                    { value: "off", label: "Off" },
                    { value: "light", label: "Light" },
                    { value: "medium", label: "Medium" },
                    { value: "strong", label: "Strong" },
                  ]}
                  value={settings.compression}
                  onChange={(v) => update("compression", v)}
                />
              </div>

              <div>
                <p className="text-sm text-slate-700 mb-1">Target loudness (LUFS)</p>
                <Segmented<number>
                  options={[
                    { value: -16, label: "-16 Podcast" },
                    { value: -14, label: "-14 Social" },
                    { value: -23, label: "-23 Broadcast" },
                  ]}
                  value={settings.targetLufs}
                  onChange={(v) => update("targetLufs", v)}
                />
              </div>
            </div>
          </section>

          <button
            type="button"
            onClick={resetSettings}
            className="w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-600 hover:bg-slate-100"
          >
            ↺ Reset to defaults
          </button>
        </div>
      </aside>

      {/* ===== Files, processing, and results ===== */}
      <div className="md:col-span-3 space-y-5">
        {/* Drag-and-drop area */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          onClick={() => !busy && inputRef.current?.click()}
          className={`cursor-pointer rounded-2xl border-2 border-dashed p-8 text-center transition
            ${dragging ? "border-blue-500 bg-blue-50" : "border-slate-300 bg-white hover:border-blue-400"}
            ${busy ? "opacity-60 cursor-not-allowed" : ""}`}
        >
          <p className="text-lg font-medium text-slate-700">Drag an audio or video file here</p>
          <p className="text-sm text-slate-500 mt-1">or click to choose a file</p>
          <button
            type="button"
            disabled={busy}
            className="mt-4 rounded-lg bg-slate-800 px-4 py-2 text-white text-sm hover:bg-slate-700 disabled:opacity-50"
            onClick={(e) => {
              e.stopPropagation();
              inputRef.current?.click();
            }}
          >
            Choose file
          </button>
          <input
            ref={inputRef}
            type="file"
            accept="audio/*,video/*"
            className="hidden"
            onChange={(e) => handleFile(e.target.files?.[0])}
          />
          <p className="text-xs text-slate-400 mt-3">Maximum {MAX_SIZE_MB} MB</p>
        </div>

        {warning && (
          <div className="rounded-lg bg-amber-50 border border-amber-300 p-3 text-sm text-amber-800">
            ⚠️ {warning}
          </div>
        )}

        {error && (
          <div role="alert" className="rounded-lg bg-red-50 border border-red-300 p-3 text-sm text-red-700">
            ❌ {error}
          </div>
        )}

        {file && (
          <div className="rounded-xl bg-white border border-slate-200 p-4">
            <p className="text-sm text-slate-500">Selected file</p>
            <p className="font-medium text-slate-800 break-all">{file.name}</p>
            <p className="text-sm text-slate-500">Size: {formatSize(file.size)}</p>
          </div>
        )}

        {file && (
          <div className="flex gap-3">
            <button
              type="button"
              onClick={handleProcess}
              disabled={busy}
              className="flex-1 rounded-lg bg-blue-600 px-4 py-3 text-white font-medium hover:bg-blue-500 disabled:opacity-50"
            >
              {busy ? "Processing..." : status === "done" ? "Process again" : "Process"}
            </button>
            <button
              type="button"
              onClick={handleReset}
              disabled={busy}
              className="rounded-lg border border-slate-300 bg-white px-4 py-3 text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        )}

        {(busy || status === "done") && (
          <div>
            <div className="flex justify-between text-sm text-slate-600 mb-1">
              <span>{status === "done" ? "Processing complete" : stageLabel}</span>
              <span>{progress}%</span>
            </div>
            <div className="h-3 w-full rounded-full bg-slate-200 overflow-hidden">
              <div className="h-full bg-blue-600 transition-all" style={{ width: `${progress}%` }} />
            </div>
          </div>
        )}

        {info && (
          <div className="rounded-lg bg-green-50 border border-green-300 p-3 text-sm text-green-800">
            ✅ {info}
          </div>
        )}

        {/* ===== Results: before-and-after player ===== */}
        {showResult && origUrl && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold text-slate-800">Results</h3>
            {previewUrl ? (
              <ABPlayer
                beforeUrl={origUrl}
                afterUrl={previewUrl}
                beforePeaks={beforePeaks}
                afterPeaks={afterPeaks}
                duration={clipDuration}
                rendering={rendering}
                note={enhInfo}
                leveled={enhance}
                downloadName={downloadName}
                sizeLabel={outSize > 0 ? formatSize(outSize) : ""}
              />
            ) : (
              <div className="rounded-xl border border-stone-300 bg-[#F4F6F5] p-6 text-sm text-stone-600">
                Preparing results...
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}