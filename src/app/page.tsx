import VoiceCleaner from "@/components/VoiceCleaner";

export default function Home() {
  return (
    <main className="min-h-screen bg-slate-50 text-slate-900 px-4 py-10">
      <div className="max-w-xl mx-auto text-center mb-8">
        <h1 className="text-3xl font-bold">ভয়েস নয়েজ রিমুভার</h1>
        <p className="mt-2 text-slate-600">
          আপনার ভয়েস রেকর্ডিং থেকে ব্যাকগ্রাউন্ড নয়েজ সরান, সম্পূর্ণ বিনামূল্যে।
        </p>
        <p className="mt-1 text-sm text-green-700">
          🔒 ফাইল কোনো সার্ভারে যায় না, সব কাজ আপনার ব্রাউজারেই হয়।
        </p>
      </div>
      <VoiceCleaner />
    </main>
  );
}