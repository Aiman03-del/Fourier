"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { estimateMp3Size, wavToMp3, type Mp3Bitrate } from "@/lib/mp3";

type Mode = "before" | "after";
type Format = "mp3" | "wav";

const MP3_KBPS: Mp3Bitrate = 192;

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type Props = {
  beforeUrl: string; // Original (mono) audio.
  afterUrl: string; // Processed audio.
  beforePeaks: Float32Array | null;
  afterPeaks: Float32Array | null;
  duration: number; // Duration in seconds.
  rendering: boolean; // Whether a new version is being rendered after settings change.
  note: string | null; // Loudness information.
  leveled: boolean; // Whether enhancement is enabled (volume is normalized).
  downloadName: string;
  sizeLabel: string;
};

// ---------- Design constants ----------
const INK = "#2341d6"; // "After": signal blue (matches --signal).
const STONE = "#a1a9b5"; // "Before": neutral gray (matches --original).
const H = 96; // Waveform height (px).
const BAR = 2; // Width of each bar.
const STEP = 3; // Distance between bars.

function fmt(t: number): string {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// Convert peaks to column heights (0-1), scaled to the maximum peak.
// The square root makes quiet sections more visible so noise levels are easier to compare.
function toColumns(peaks: Float32Array | null, cols: number): Float32Array | null {
  if (!peaks || cols <= 0) return null;
  const out = new Float32Array(cols);
  const per = peaks.length / cols;
  let max = 0;
  for (let c = 0; c < cols; c++) {
    const s = Math.floor(c * per);
    const e = Math.max(s + 1, Math.floor((c + 1) * per));
    let m = 0;
    for (let i = s; i < e && i < peaks.length; i++) if (peaks[i] > m) m = peaks[i];
    out[c] = m;
    if (m > max) max = m;
  }
  if (max > 0) for (let c = 0; c < cols; c++) out[c] = Math.sqrt(out[c] / max);
  return out;
}

function PlayIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="5" width="4" height="14" rx="1" />
      <rect x="14" y="5" width="4" height="14" rx="1" />
    </svg>
  );
}

export default function ABPlayer({
  beforeUrl,
  afterUrl,
  beforePeaks,
  afterPeaks,
  duration,
  rendering,
  note,
  leveled,
  downloadName,
  sizeLabel,
}: Props) {
  const [mode, setMode] = useState<Mode>("after");
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [width, setWidth] = useState(0);

  const beforeRef = useRef<HTMLAudioElement>(null);
  const afterRef = useRef<HTMLAudioElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  const modeRef = useRef<Mode>("after"); // Latest mode for event handlers.
  const wantPlayRef = useRef(false); // Whether playback should resume after audio reloads.
  const timeRef = useRef(0); // Most recently known playback position.
  const draggingRef = useRef(false);

  const activeEl = () => (modeRef.current === "after" ? afterRef.current : beforeRef.current);

  // ---------- Measure waveform width ----------
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---------- Update the playhead during playback ----------
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      const el = modeRef.current === "after" ? afterRef.current : beforeRef.current;
      if (el) {
        timeRef.current = el.currentTime;
        setTime(el.currentTime);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // ---------- Waveform columns ----------
  const cols = Math.floor(width / STEP);
  const beforeCols = useMemo(() => toColumns(beforePeaks, cols), [beforePeaks, cols]);
  const afterCols = useMemo(() => toColumns(afterPeaks, cols), [afterPeaks, cols]);

  // ---------- Draw the waveform ----------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr; // Resizing clears the canvas.
    canvas.height = H * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    const mid = H / 2;
    const playX = duration > 0 ? Math.min(1, time / duration) * width : 0;

    // Thin center line.
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = STONE;
    ctx.fillRect(0, mid - 0.5, width, 1);

    // Draw the active waveform in full color and on top; fade the inactive one.
    const drawSet = (c: Float32Array | null, color: string, active: boolean) => {
      if (!c) return;
      const played = active ? 1 : 0.35;
      const unplayed = active ? 0.5 : 0.2;
      ctx.fillStyle = color;
      for (let i = 0; i < c.length; i++) {
        const x = i * STEP;
        const h = Math.max(1.5, c[i] * (mid - 3));
        ctx.globalAlpha = x < playX ? played : unplayed;
        ctx.fillRect(x, mid - h, BAR, h * 2);
      }
    };
    if (mode === "after") {
      drawSet(beforeCols, STONE, false);
      drawSet(afterCols, INK, true);
    } else {
      drawSet(afterCols, INK, false);
      drawSet(beforeCols, STONE, true);
    }

    // Playhead.
    if (duration > 0) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = INK;
      ctx.fillRect(Math.max(0, playX - 1), 0, 2, H);
    }
  }, [width, time, mode, beforeCols, afterCols, duration]);

  // ---------- Controls ----------
  function seekTo(t: number) {
    const clamped = Math.min(Math.max(0, t), duration);
    const el = activeEl();
    if (el) el.currentTime = clamped;
    timeRef.current = clamped;
    setTime(clamped);
  }

  function togglePlay() {
    const el = activeEl();
    if (!el) return;
    if (el.paused) {
      wantPlayRef.current = true;
      el.play().catch(() => {
        wantPlayRef.current = false;
      });
    } else {
      wantPlayRef.current = false;
      el.pause();
    }
  }

  // Switch between versions at the same playback position.
  function switchTo(next: Mode) {
    if (next === modeRef.current) return;
    const from = activeEl();
    const to = next === "after" ? afterRef.current : beforeRef.current;
    if (!from || !to) return;
    const t = from.currentTime;
    const wasPlaying = !from.paused;
    from.pause();
    to.currentTime = t;
    modeRef.current = next; // Update first so the old audio's pause event is ignored.
    setMode(next);
    if (wasPlaying) to.play().catch(() => {});
  }

  function seekFromPointer(e: React.PointerEvent) {
    const box = boxRef.current;
    if (!box) return;
    const r = box.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    seekTo(ratio * duration);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowRight") seekTo(timeRef.current + 5);
    else if (e.key === "ArrowLeft") seekTo(timeRef.current - 5);
    else if (e.key === "Home") seekTo(0);
    else if (e.key === "End") seekTo(duration);
    else if (e.key === " " || e.key === "Enter") togglePlay();
    else return;
    e.preventDefault();
  }

  // Handle events from both audio elements, but only respond to the active one.
  const bind = (which: Mode) => ({
    onPlay: () => {
      if (modeRef.current === which) setPlaying(true);
    },
    onPause: () => {
      if (modeRef.current === which) setPlaying(false);
    },
    onEnded: () => {
      if (modeRef.current === which) {
        wantPlayRef.current = false;
        setPlaying(false);
      }
    },
  });

  const tabs: { id: Mode; title: string; sub: string; color: string }[] = [
    { id: "before", title: "Original", sub: "As recorded", color: STONE },
    { id: "after", title: "Cleaned", sub: "Noise removed", color: INK },
  ];

  // ---------- Download ----------
  const [format, setFormat] = useState<Format>("mp3");
  const [encoding, setEncoding] = useState<number | null>(null); // MP3 encode progress (0-1), null when idle.
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const mp3CacheRef = useRef<{ src: string; url: string } | null>(null); // Reuse the MP3 until settings change.

  // Free the cached MP3 when the processed audio changes or the player unmounts.
  useEffect(() => {
    return () => {
      if (mp3CacheRef.current) {
        URL.revokeObjectURL(mp3CacheRef.current.url);
        mp3CacheRef.current = null;
      }
    };
  }, [afterUrl]);

  const canDownload = !rendering && encoding === null;
  const baseName = downloadName.replace(/\.wav$/i, "");
  const sizeHint =
    format === "wav" ? sizeLabel : duration > 0 ? `about ${formatBytes(estimateMp3Size(duration, MP3_KBPS))}` : "";

  function saveFile(url: string, name: string) {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function handleDownload() {
    if (!canDownload) return;
    setDownloadError(null);
    if (format === "wav") {
      saveFile(afterUrl, `${baseName}.wav`);
      return;
    }
    if (mp3CacheRef.current?.src === afterUrl) {
      saveFile(mp3CacheRef.current.url, `${baseName}.mp3`);
      return;
    }
    setEncoding(0);
    try {
      const wav = await (await fetch(afterUrl)).blob();
      const mp3 = await wavToMp3(wav, MP3_KBPS, (r) => setEncoding(r));
      const url = URL.createObjectURL(mp3);
      if (mp3CacheRef.current) URL.revokeObjectURL(mp3CacheRef.current.url);
      mp3CacheRef.current = { src: afterUrl, url };
      saveFile(url, `${baseName}.mp3`);
    } catch (e) {
      console.error(e);
      setDownloadError("Could not create the MP3 file. Download the WAV instead.");
    } finally {
      setEncoding(null);
    }
  }

  return (
    <div className="space-y-4">
      {/* Hidden audio elements used for playback. */}
      <audio ref={beforeRef} src={beforeUrl} preload="auto" {...bind("before")} />
      <audio
        ref={afterRef}
        src={afterUrl}
        preload="auto"
        {...bind("after")}
        onLoadedMetadata={(e) => {
          // Restore the previous position and resume playback when updated audio loads.
          const el = e.currentTarget;
          if (timeRef.current > 0) el.currentTime = Math.min(timeRef.current, el.duration || timeRef.current);
          if (modeRef.current === "after" && wantPlayRef.current) el.play().catch(() => {});
        }}
      />

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={togglePlay}
          aria-label={playing ? "Pause" : "Play"}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-ink text-white hover:bg-signal focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal"
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <p className="mr-auto text-lg font-semibold tabular-nums">
          {fmt(time)} <span className="font-normal text-muted">/ {fmt(duration)}</span>
        </p>

        {/* Original / cleaned switch */}
        <div role="radiogroup" aria-label="Choose audio version" className="flex border border-line">
          {tabs.map((t, i) => {
            const active = mode === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={active}
                title={t.sub}
                onClick={() => switchTo(t.id)}
                className={`flex items-center gap-2 px-3 py-2 text-sm transition-colors focus-visible:relative focus-visible:outline-2 focus-visible:outline-signal ${
                  i > 0 ? "border-l border-line" : ""
                } ${active ? "bg-panel font-semibold" : "text-muted hover:text-ink"}`}
              >
                <span className="h-2 w-2 rounded-full" style={{ background: t.color }} />
                {t.title}
              </button>
            );
          })}
        </div>
      </div>

      {/* Click or drag the waveform to seek. */}
      <div
        ref={boxRef}
        role="slider"
        tabIndex={0}
        aria-label="Audio position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(time)}
        aria-valuetext={`${fmt(time)} / ${fmt(duration)}`}
        onKeyDown={onKeyDown}
        onPointerDown={(e) => {
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          seekFromPointer(e);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) seekFromPointer(e);
        }}
        onPointerUp={() => {
          draggingRef.current = false;
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
        className="cursor-pointer touch-pan-y select-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-signal"
        style={{ height: H }}
      >
        <canvas ref={canvasRef} style={{ width: "100%", height: H, display: "block" }} />
      </div>

      <p className="text-xs leading-relaxed text-muted">
        {rendering
          ? "Applying your new settings..."
          : "Where the gray original rises above the blue, that is noise that was removed. Switch versions while playing to compare at the same moment."}
      </p>

      <div className="space-y-3 border-t border-line pt-4">
        <div className="space-y-0.5 text-xs text-muted">
          {note && <p className="tabular-nums">{note}</p>}
          {leveled && <p>Volume was normalized, so the cleaned version may sound louder.</p>}
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-stretch">
          <div role="radiogroup" aria-label="File format" className="flex border border-line">
            {(
              [
                { id: "mp3", label: "MP3", sub: "Smaller" },
                { id: "wav", label: "WAV", sub: "Lossless" },
              ] as const
            ).map((f, i) => {
              const active = format === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={encoding !== null}
                  onClick={() => setFormat(f.id)}
                  className={`flex-1 px-4 py-1.5 text-left transition-colors disabled:opacity-50 focus-visible:relative focus-visible:outline-2 focus-visible:outline-signal sm:flex-none ${
                    i > 0 ? "border-l border-line" : ""
                  } ${active ? "bg-panel" : "hover:bg-panel/60"}`}
                >
                  <span className={`block text-sm ${active ? "font-semibold" : "text-muted"}`}>{f.label}</span>
                  <span className="block text-xs text-muted">{f.sub}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={handleDownload}
            disabled={!canDownload}
            className={`flex-1 rounded-md px-5 py-3 text-center font-medium text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal ${
              canDownload ? "bg-signal hover:bg-signal-dark" : "cursor-not-allowed bg-original"
            }`}
          >
            {encoding !== null
              ? `Creating MP3... ${Math.round(encoding * 100)}%`
              : `Download ${format.toUpperCase()}${sizeHint ? ` (${sizeHint})` : ""}`}
          </button>
        </div>

        <p className="text-xs text-muted">
          {format === "mp3"
            ? `MP3 at ${MP3_KBPS} kbps works everywhere and is about 7 times smaller than WAV.`
            : "WAV keeps full quality but is large, about 5.5 MB per minute."}
        </p>

        {downloadError && (
          <p role="alert" className="border-l-2 border-danger pl-3 text-sm text-danger">
            {downloadError}
          </p>
        )}
      </div>
    </div>
  );
}