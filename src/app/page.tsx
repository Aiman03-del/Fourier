import VoiceCleaner from "@/components/VoiceCleaner";

export default function Home() {
  return (
    <main className="min-h-screen bg-slate-50 text-slate-900 px-4 py-10">
      <div className="max-w-xl mx-auto text-center mb-8">
        <h1 className="text-3xl font-bold">Fourier</h1>
        <p className="mt-2 text-slate-600">
          Clean up background noise from your voice recordings for free.
        </p>
        <p className="mt-1 text-sm text-green-700">
          🔒 Your files never leave your browser; all processing happens locally.
        </p>
      </div>
      <VoiceCleaner />
    </main>
  );
}