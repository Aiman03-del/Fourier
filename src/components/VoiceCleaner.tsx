"use client"; // এই কম্পোনেন্ট শুধু ব্রাউজারে চলবে (SSR নেই)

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

// ---------- সেটিংস ----------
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

// ছোট বাটন-সারি (একটি বেছে নেওয়ার জন্য)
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

  const [strength, setStrength] = useState(80); // নয়েজ রিমুভালের মাত্রা (০-১০০)
  const [enhance, setEnhance] = useState(true); // এনহান্সমেন্ট চালু/বন্ধ
  const [settings, setSettings] = useState<EnhanceSettings>({ ...DEFAULT_ENHANCE });
  const [panelOpen, setPanelOpen] = useState(false); // মোবাইলে প্যানেল খোলা কিনা

  const [enhInfo, setEnhInfo] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null); // "পরে" অডিওর URL
  const [origUrl, setOrigUrl] = useState<string | null>(null); // "আগে" অডিওর URL (ডিকোড করা মনো)
  const [outSize, setOutSize] = useState(0); // আউটপুট WAV-এর সাইজ (বাইট)
  const [beforePeaks, setBeforePeaks] = useState<Float32Array | null>(null); // তরঙ্গের তথ্য
  const [afterPeaks, setAfterPeaks] = useState<Float32Array | null>(null);
  const [clipDuration, setClipDuration] = useState(0); // অডিওর দৈর্ঘ্য (সেকেন্ড)
  const [wetVersion, setWetVersion] = useState(0); // প্রতিবার নতুন প্রসেস শেষ হলে বাড়ে

  const inputRef = useRef<HTMLInputElement>(null);
  const decodedRef = useRef<AudioBuffer | null>(null); // আসল (dry) মনো ৪৮kHz
  const wetRef = useRef<{ wet: Float32Array; delay: number } | null>(null); // RNNoise-এর ফলাফল
  const previewUrlRef = useRef<string | null>(null); // মেমরি লিক এড়াতে URL মনে রাখি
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

  // "পরে" অডিওর URL মুছি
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

  // "আগে" অডিওর URL মুছি
  function clearOriginal() {
    if (origUrlRef.current) {
      URL.revokeObjectURL(origUrlRef.current);
      origUrlRef.current = null;
    }
    setOrigUrl(null);
    setBeforePeaks(null);
    setClipDuration(0);
  }

  // পেজ বন্ধ হলে দুটি URL-ই পরিষ্কার
  useEffect(() => {
    return () => {
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      if (origUrlRef.current) URL.revokeObjectURL(origUrlRef.current);
    };
  }, []);

  // কোনো সেটিং বদলালে বা নতুন প্রসেস শেষ হলে চূড়ান্ত অডিও নতুন করে বানাই
  // (RNNoise আবার চলে না; শুধু মিক্স + এনহান্সমেন্ট চলে)
  useEffect(() => {
    if (wetVersion === 0) return;
    let cancelled = false; // নতুন পরিবর্তন এলে পুরনো কাজের ফলাফল ফেলে দিই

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
            ? `লাউডনেস: ${r.loudnessBefore.toFixed(1)} → ${r.loudnessAfter.toFixed(1)} LUFS (লক্ষ্য ${settings.targetLufs}), গেইন ${r.gainDb >= 0 ? "+" : ""}${r.gainDb.toFixed(1)} dB`
            : "অডিওটি প্রায় নীরব, তাই লাউডনেস ঠিক করা হয়নি।";
        }
        if (cancelled) return;

        const blob = encodeWav(out, dryBuf.sampleRate);
        const url = URL.createObjectURL(blob);

        if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current); // পুরনো URL মুছি
        previewUrlRef.current = url;
        setPreviewUrl(url);
        setAfterPeaks(computePeaks(out)); // তরঙ্গের জন্য
        setOutSize(blob.size);
        setEnhInfo(note);
        setError(null);
      } catch (e) {
        console.error(e);
        if (!cancelled) setError("অডিও এনহান্সমেন্টে সমস্যা হয়েছে। এনহান্স বন্ধ করে আবার চেষ্টা করুন।");
      } finally {
        if (!cancelled) setRendering(false);
      }
    }, 250); // স্লাইডার টানার সময় বারবার না চালানোর জন্য ডিবাউন্স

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
      setError("এই ফাইলটি সাপোর্ট করা হয় না। অনুগ্রহ করে অডিও বা ভিডিও ফাইল দিন।");
      return;
    }
    if (f.size > MAX_SIZE_MB * 1024 * 1024) {
      setFile(null);
      setError(`ফাইলটি অনেক বড় (${formatSize(f.size)})। সর্বোচ্চ ${MAX_SIZE_MB} MB পর্যন্ত দেওয়া যাবে।`);
      return;
    }
    if (f.size > WARN_SIZE_MB * 1024 * 1024) {
      setWarning(
        "ফাইলটি বড়, তাই প্রসেস হতে বেশি সময় লাগতে পারে এবং কম র‍্যামের ডিভাইসে সমস্যা হতে পারে। প্রসেস চলার সময় ট্যাব বন্ধ করবেন না।"
      );
    }
    setFile(f);
  }

  function onDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    handleFile(e.dataTransfer.files?.[0]);
  }

  // ---------- আসল প্রসেস: ডিকোড (০-৩০%) -> RNNoise (৩০-৯৫%) -> মেলানো ----------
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

      // "আগে" প্লেয়ারের জন্য ডিকোড করা মনো অডিও থেকে WAV বানাই
      // (এতে দুই সংস্করণের দৈর্ঘ্য হুবহু সমান থাকে এবং ভিডিও ফাইলেও কাজ করে)
      const dry = buffer.getChannelData(0);
      const dryUrl = URL.createObjectURL(encodeWav(dry, buffer.sampleRate));
      origUrlRef.current = dryUrl;
      setOrigUrl(dryUrl);
      setBeforePeaks(computePeaks(dry));
      setClipDuration(buffer.duration);

      if (buffer.duration > WARN_DURATION_MIN * 60) {
        setWarning(
          `অডিওটি ${formatDuration(buffer.duration)} মিনিটের লম্বা। প্রসেস হতে বেশ সময় লাগতে পারে।`
        );
      }

      const wet = await runRnnoise(buffer, (p, label) => {
        setProgress(30 + Math.round(p * 0.65));
        setStageLabel(label);
      });

      setProgress(96);
      setStageLabel("সিগন্যাল মেলানো হচ্ছে...");
      await new Promise((r) => setTimeout(r, 0));
      const delay = estimateDelay(buffer.getChannelData(0), wet);

      wetRef.current = { wet, delay };
      setWetVersion((v) => v + 1); // এতে উপরের useEffect চূড়ান্ত অডিও বানাবে

      setProgress(100);
      setInfo(`দৈর্ঘ্য: ${formatDuration(buffer.duration)} | প্রসেস সম্পন্ন`);
      setStatus("done");
    } catch (err) {
      setStatus("error");
      setProgress(0);
      setError(
        err instanceof AudioDecodeError || err instanceof DenoiseError
          ? err.message
          : "অপ্রত্যাশিত সমস্যা হয়েছে। পেজ রিফ্রেশ করে আবার চেষ্টা করুন।"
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
  // ডাউনলোডের ফাইলের নাম: আসলনাম-cleaned.wav
  const downloadName = file ? `${file.name.replace(/\.[^.]+$/, "")}-cleaned.wav` : "cleaned.wav";
  const showResult = Boolean(origUrl) && (Boolean(previewUrl) || rendering);

  return (
    <div className="w-full max-w-4xl mx-auto grid gap-6 md:grid-cols-5">
      {/* ===== ডান পাশের সেটিং প্যানেল (মোবাইলে সবার উপরে) ===== */}
      <aside className="order-first md:order-none md:col-span-2 space-y-3">
        <button
          type="button"
          onClick={() => setPanelOpen((o) => !o)}
          className="md:hidden w-full rounded-lg border border-slate-300 bg-white px-4 py-3 text-sm font-medium text-slate-700 flex justify-between"
        >
          <span>⚙️ সেটিংস (নয়েজ মাত্রা ও এনহান্স)</span>
          <span>{panelOpen ? "▲" : "▼"}</span>
        </button>

        <div
          className={`${panelOpen ? "block" : "hidden"} md:block rounded-xl bg-white border border-slate-200 p-4 space-y-5`}
        >
          {/* প্রিসেট */}
          <section>
            <h3 className="text-sm font-semibold text-slate-800 mb-2">রেডিমেড প্রিসেট</h3>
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
              {activePreset ? activePreset.desc : enhance ? "কাস্টম সেটিং" : "এনহান্সমেন্ট বন্ধ আছে"}
            </p>
          </section>

          {/* নয়েজ রিমুভাল */}
          <section>
            <div className="flex justify-between text-sm">
              <label htmlFor="strength" className="font-semibold text-slate-800">
                নয়েজ রিমুভালের মাত্রা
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
              বেশি হলে নয়েজ বেশি কমে, তবে কণ্ঠ রোবটের মতো শোনাতে পারে।
            </p>
          </section>

          {/* এনহান্সমেন্ট */}
          <section className="space-y-4">
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={enhance}
                onChange={(e) => setEnhance(e.target.checked)}
                className="mt-1 h-4 w-4"
              />
              <span>
                <span className="block text-sm font-semibold text-slate-800">ভয়েস এনহান্সমেন্ট</span>
                <span className="block text-xs text-slate-500">
                  নিচের কন্ট্রোলগুলো দিয়ে কণ্ঠের টোন ও ভলিউম ঠিক করুন।
                </span>
              </span>
            </label>

            <div className={`space-y-4 ${enhance ? "" : "opacity-40 pointer-events-none"}`}>
              <div>
                <div className="flex justify-between text-sm">
                  <label htmlFor="hp" className="text-slate-700">গুনগুন কাটা (হাই-পাস)</label>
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
                <p className="text-xs text-slate-500">বেশি হলে নিচু গুনগুন কমে, কিন্তু কণ্ঠ পাতলা লাগতে পারে।</p>
              </div>

              <div>
                <div className="flex justify-between text-sm">
                  <label htmlFor="pr" className="text-slate-700">কণ্ঠের স্পষ্টতা</label>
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
                <p className="text-xs text-slate-500">বেশি হলে কথা স্পষ্ট হয়, তবে কড়া ও তীক্ষ্ণ শোনাতে পারে।</p>
              </div>

              <div>
                <p className="text-sm text-slate-700 mb-1">জোরে-আস্তের ব্যবধান (কম্প্রেশন)</p>
                <Segmented<CompressionLevel>
                  options={[
                    { value: "off", label: "বন্ধ" },
                    { value: "light", label: "হালকা" },
                    { value: "medium", label: "মাঝারি" },
                    { value: "strong", label: "কড়া" },
                  ]}
                  value={settings.compression}
                  onChange={(v) => update("compression", v)}
                />
              </div>

              <div>
                <p className="text-sm text-slate-700 mb-1">লক্ষ্য ভলিউম (LUFS)</p>
                <Segmented<number>
                  options={[
                    { value: -16, label: "-16 পডকাস্ট" },
                    { value: -14, label: "-14 সোশ্যাল" },
                    { value: -23, label: "-23 ব্রডকাস্ট" },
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
            ↺ ডিফল্টে ফেরান
          </button>
        </div>
      </aside>

      {/* ===== বাম পাশ: ফাইল, প্রসেস, ফলাফল ===== */}
      <div className="md:col-span-3 space-y-5">
        {/* ড্র্যাগ-ড্রপ এলাকা */}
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
          <p className="text-lg font-medium text-slate-700">এখানে অডিও/ভিডিও ফাইল টেনে আনুন</p>
          <p className="text-sm text-slate-500 mt-1">অথবা ক্লিক করে ফাইল বেছে নিন</p>
          <button
            type="button"
            disabled={busy}
            className="mt-4 rounded-lg bg-slate-800 px-4 py-2 text-white text-sm hover:bg-slate-700 disabled:opacity-50"
            onClick={(e) => {
              e.stopPropagation();
              inputRef.current?.click();
            }}
          >
            ফাইল বাছাই করুন
          </button>
          <input
            ref={inputRef}
            type="file"
            accept="audio/*,video/*"
            className="hidden"
            onChange={(e) => handleFile(e.target.files?.[0])}
          />
          <p className="text-xs text-slate-400 mt-3">সর্বোচ্চ {MAX_SIZE_MB} MB</p>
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
            <p className="text-sm text-slate-500">নির্বাচিত ফাইল</p>
            <p className="font-medium text-slate-800 break-all">{file.name}</p>
            <p className="text-sm text-slate-500">সাইজ: {formatSize(file.size)}</p>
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
              {busy ? "প্রসেস চলছে..." : status === "done" ? "আবার প্রসেস করুন" : "প্রসেস করুন"}
            </button>
            <button
              type="button"
              onClick={handleReset}
              disabled={busy}
              className="rounded-lg border border-slate-300 bg-white px-4 py-3 text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            >
              বাতিল
            </button>
          </div>
        )}

        {(busy || status === "done") && (
          <div>
            <div className="flex justify-between text-sm text-slate-600 mb-1">
              <span>{status === "done" ? "প্রসেস সম্পন্ন" : stageLabel}</span>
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

        {/* ===== ফলাফল: আগে/পরে তুলনা প্লেয়ার ===== */}
        {showResult && origUrl && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold text-slate-800">ফলাফল</h3>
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
                ফলাফল তৈরি হচ্ছে…
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}