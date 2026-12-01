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
  label,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="grid border border-line"
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((o, i) => {
        const active = o.value === value;
        return (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(o.value)}
            className={`px-1 py-2 text-xs transition-colors disabled:opacity-50 focus-visible:relative focus-visible:outline-2 focus-visible:outline-signal ${
              i > 0 ? "border-l border-line" : ""
            } ${active ? "bg-ink text-white" : "bg-surface text-ink hover:bg-panel"}`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// A labelled slider row with its current value on the right.
function SliderRow({
  id,
  label,
  value,
  hint,
  children,
}: {
  id: string;
  label: string;
  value: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <label htmlFor={id}>{label}</label>
        <span className="tabular-nums text-muted">{value}</span>
      </div>
      {children}
      <p className="text-xs leading-relaxed text-muted">{hint}</p>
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

  const settingsPanel = (
    <div className="space-y-7">
      <section>
        <h2 className="mb-3 text-sm font-semibold">Start from a preset</h2>
        <div className="flex flex-wrap gap-1.5">
          {PRESETS.map((p) => {
            const active = activePreset?.id === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => applyPreset(p)}
                aria-pressed={active}
                className={`rounded-full border px-3 py-1.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal ${
                  active
                    ? "border-signal bg-signal text-white"
                    : "border-line bg-surface text-ink hover:border-ink"
                }`}
              >
                {p.label}
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-xs text-muted">
          {activePreset ? activePreset.desc : enhance ? "Custom settings." : "Voice enhancement is off."}
        </p>
      </section>

      <section>
        <SliderRow
          id="strength"
          label="Noise reduction"
          value={`${strength}%`}
          hint="Higher values remove more noise but can make voices sound robotic."
        >
          <input
            id="strength"
            type="range"
            min={0}
            max={100}
            step={5}
            value={strength}
            onChange={(e) => setStrength(Number(e.target.value))}
            className="my-1"
          />
        </SliderRow>
      </section>

      <section className="space-y-5">
        <label className="flex cursor-pointer items-center justify-between gap-3">
          <span className="text-sm font-semibold">Voice enhancement</span>
          <input
            type="checkbox"
            role="switch"
            checked={enhance}
            onChange={(e) => setEnhance(e.target.checked)}
            className="h-4 w-4 accent-[var(--signal)]"
          />
        </label>

        <div
          className={`space-y-5 border-l-2 border-line pl-4 ${enhance ? "" : "pointer-events-none opacity-40"}`}
          aria-disabled={!enhance}
        >
          <SliderRow
            id="hp"
            label="Low hum cut"
            value={`${settings.highpassHz} Hz`}
            hint="Removes rumble and hum below this frequency. Too high makes voices thin."
          >
            <input
              id="hp"
              type="range"
              min={60}
              max={150}
              step={5}
              value={settings.highpassHz}
              onChange={(e) => update("highpassHz", Number(e.target.value))}
              className="my-1"
            />
          </SliderRow>

          <SliderRow
            id="pr"
            label="Speech clarity"
            value={`+${settings.presenceDb.toFixed(1)} dB`}
            hint="Lifts the range around 3 kHz. Too much sounds harsh."
          >
            <input
              id="pr"
              type="range"
              min={0}
              max={5}
              step={0.5}
              value={settings.presenceDb}
              onChange={(e) => update("presenceDb", Number(e.target.value))}
              className="my-1"
            />
          </SliderRow>

          <div>
            <p className="mb-1.5 text-sm">Even out volume</p>
            <Segmented<CompressionLevel>
              label="Compression"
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
            <p className="mb-1.5 text-sm">Loudness target</p>
            <Segmented<number>
              label="Loudness target"
              options={[
                { value: -16, label: "Podcast" },
                { value: -14, label: "Social" },
                { value: -23, label: "Broadcast" },
              ]}
              value={settings.targetLufs}
              onChange={(v) => update("targetLufs", v)}
            />
            <p className="mt-1.5 text-xs tabular-nums text-muted">{settings.targetLufs} LUFS</p>
          </div>
        </div>
      </section>

      <button
        type="button"
        onClick={resetSettings}
        className="text-xs text-muted underline underline-offset-4 hover:text-ink"
      >
        Reset to defaults
      </button>
    </div>
  );

  return (
    <div className="grid overflow-hidden rounded-lg border border-line bg-surface md:grid-cols-[minmax(0,1fr)_320px]">
      {/* ===== File, processing, and results ===== */}
      <div className="space-y-6 p-5 sm:p-8">
        <input
          ref={inputRef}
          type="file"
          accept="audio/*,video/*"
          className="hidden"
          onChange={(e) => handleFile(e.target.files?.[0])}
        />

        {!file ? (
          <div
            role="button"
            tabIndex={0}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            onClick={() => inputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                inputRef.current?.click();
              }
            }}
            className={`flex min-h-64 cursor-pointer flex-col items-center justify-center rounded-md border-2 border-dashed px-6 py-12 text-center transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal ${
              dragging ? "border-signal bg-signal/5" : "border-line hover:border-ink"
            }`}
          >
            <p className="text-xl font-semibold">Drop a recording here</p>
            <p className="mt-1 text-sm text-muted">or click to choose a file</p>
            <p className="mt-6 text-xs text-muted">
              Audio or video, up to {MAX_SIZE_MB} MB. MP3, WAV, M4A, MP4, MOV and more.
            </p>
          </div>
        ) : (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={`flex flex-wrap items-center gap-x-4 gap-y-3 rounded-md border px-4 py-3 ${
              dragging ? "border-signal bg-signal/5" : "border-line"
            }`}
          >
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium" title={file.name}>
                {file.name}
              </p>
              <p className="text-sm text-muted tabular-nums">
                {formatSize(file.size)}
                {clipDuration > 0 && `, ${formatDuration(clipDuration)}`}
              </p>
            </div>
            <div className="flex gap-4 text-sm">
              <button
                type="button"
                disabled={busy}
                onClick={() => inputRef.current?.click()}
                className="text-muted underline underline-offset-4 hover:text-ink disabled:opacity-50"
              >
                Change file
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleReset}
                className="text-muted underline underline-offset-4 hover:text-ink disabled:opacity-50"
              >
                Remove
              </button>
            </div>
          </div>
        )}

        {warning && (
          <p className="border-l-2 border-warn pl-3 text-sm text-warn">{warning}</p>
        )}

        {error && (
          <p role="alert" className="border-l-2 border-danger pl-3 text-sm text-danger">
            {error}
          </p>
        )}

        {file && status !== "done" && (
          <div className="space-y-3">
            <button
              type="button"
              onClick={handleProcess}
              disabled={busy}
              className="w-full rounded-md bg-signal px-4 py-3 font-medium text-white transition-colors hover:bg-signal-dark disabled:cursor-wait disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal"
            >
              {busy ? "Cleaning..." : "Clean audio"}
            </button>

            {busy && (
              <div aria-live="polite">
                <div className="mb-1.5 flex justify-between text-xs text-muted">
                  <span>{stageLabel}</span>
                  <span className="tabular-nums">{progress}%</span>
                </div>
                <div
                  className="h-1 w-full bg-panel"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progress}
                >
                  <div className="h-full bg-signal transition-[width]" style={{ width: `${progress}%` }} />
                </div>
              </div>
            )}
          </div>
        )}

        {/* ===== Results: before-and-after player ===== */}
        {showResult && origUrl && (
          <section aria-label="Result">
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
              <p className="py-10 text-center text-sm text-muted">Preparing the result...</p>
            )}
          </section>
        )}

        {!file && !error && (
          <p className="text-sm leading-relaxed text-muted">
            Works best on speech: voice notes, interviews, lectures and phone recordings. You can change the
            settings after cleaning and hear the difference straight away.
          </p>
        )}
      </div>

      {/* ===== Settings ===== */}
      <aside className="border-t border-line bg-panel/50 md:border-l md:border-t-0">
        <button
          type="button"
          onClick={() => setPanelOpen((o) => !o)}
          aria-expanded={panelOpen}
          aria-controls="sound-settings"
          className="flex w-full items-center justify-between px-5 py-4 text-sm font-semibold md:hidden"
        >
          Sound settings
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            aria-hidden="true"
            className={`transition-transform ${panelOpen ? "rotate-180" : ""}`}
          >
            <path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </button>
        <div id="sound-settings" className={`${panelOpen ? "block" : "hidden"} px-5 pb-6 md:block md:p-6`}>
          {settingsPanel}
        </div>
      </aside>
    </div>
  );
}