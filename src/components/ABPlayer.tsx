"use client";

import { useEffect, useMemo, useRef, useState } from "react";

type Mode = "before" | "after";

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
const INK = "#0E4F4A"; // "After": dark teal.
const STONE = "#B7AFA3"; // "Before": stone gray.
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
    { id: "before", title: "Before", sub: "Original recording", color: STONE },
    { id: "after", title: "After", sub: "Noise reduced", color: INK },
  ];

  const canDownload = !rendering;

  return (
    <div className="rounded-xl border border-stone-300 bg-[#F4F6F5] p-4 space-y-4">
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

      {/* Before / after switch */}
      <div
        role="radiogroup"
        aria-label="Choose audio version"
        className="grid grid-cols-2 gap-1 rounded-lg bg-stone-200/70 p-1"
      >
        {tabs.map((t) => {
          const active = mode === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => switchTo(t.id)}
              className={`rounded-md px-3 py-2 text-left transition-colors ${
                active ? "bg-white ring-1 ring-stone-300" : "hover:bg-white/60"
              }`}
            >
              <span className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full" style={{ background: t.color }} />
                <span className="text-sm font-semibold text-stone-900">{t.title}</span>
              </span>
              <span className="mt-0.5 block text-xs text-stone-500">{t.sub}</span>
            </button>
          );
        })}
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
        className="cursor-pointer touch-pan-y select-none rounded-lg bg-white ring-1 ring-stone-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0E4F4A]"
        style={{ height: H }}
      >
        <canvas ref={canvasRef} style={{ width: "100%", height: H, display: "block" }} />
      </div>

      {/* Play button and time */}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={togglePlay}
          aria-label={playing ? "Pause" : "Play"}
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#0E4F4A] text-white hover:bg-[#0B3F3B] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0E4F4A]"
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <div className="min-w-0 flex-1">
          <p className="text-lg font-semibold tabular-nums text-stone-900">
            {fmt(time)} <span className="font-normal text-stone-400">/ {fmt(duration)}</span>
          </p>
          <p className="text-xs text-stone-500">
            {mode === "after" ? "Listening to the noise-reduced version" : "Listening to the original recording"}
          </p>
        </div>
        {rendering && <span className="text-xs text-[#0E4F4A]">Updating...</span>}
      </div>

      <p className="text-xs text-stone-500">
        Click anywhere on the waveform to seek. Switching between versions during playback continues
        from the same position. Noise reduction is visible where the gray waveform extends beyond
        the green one.
      </p>

      {/* Information */}
      {(note || leveled) && (
        <div className="space-y-1 text-xs text-stone-500">
          {note && <p>{note}</p>}
          {leveled && <p>Volume was normalized, so the processed audio may sound louder than the original.</p>}
        </div>
      )}

      {/* Download */}
      <a
        href={canDownload ? afterUrl : undefined}
        download={downloadName}
        aria-disabled={!canDownload}
        onClick={(e) => {
          if (!canDownload) e.preventDefault(); // Disable downloads while rendering.
        }}
        className={`block w-full rounded-lg px-4 py-3 text-center font-medium text-white ${
          canDownload ? "bg-[#0E4F4A] hover:bg-[#0B3F3B]" : "cursor-not-allowed bg-stone-400"
        }`}
      >
        Download WAV{sizeLabel && ` (${sizeLabel})`}
      </a>
      <p className="text-center text-xs text-stone-500">
        WAV files are large (about 5.5 MB per minute). MP3 export may be added later.
      </p>
    </div>
  );
}