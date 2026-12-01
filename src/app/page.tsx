import VoiceCleaner from "@/components/VoiceCleaner";

// A square wave approximated by its first five odd sine harmonics:
// the idea behind the Fourier series, drawn as the logo mark.
function harmonicPath(width: number, height: number): string {
  const mid = height / 2;
  const amp = height * 0.36;
  const cycles = 2;
  const points: string[] = [];
  for (let x = 0; x <= width; x += 1) {
    const t = (x / width) * cycles * 2 * Math.PI;
    let y = 0;
    for (let k = 1; k <= 9; k += 2) y += Math.sin(k * t) / k;
    points.push(`${x},${(mid - y * amp * (4 / Math.PI)).toFixed(2)}`);
  }
  return `M${points.join(" L")}`;
}

export default function Home() {
  return (
    <main className="min-h-screen px-4 pb-16 pt-8 sm:px-6 sm:pt-12">
      <div className="mx-auto max-w-5xl">
        <header className="mb-8 flex flex-col gap-4 sm:mb-10 sm:flex-row sm:items-end sm:justify-between">
          <div className="flex items-center gap-3">
            <svg
              width="88"
              height="30"
              viewBox="0 0 120 40"
              aria-hidden="true"
              className="shrink-0"
            >
              <path
                d={harmonicPath(120, 40)}
                fill="none"
                stroke="var(--signal)"
                strokeWidth="3"
                strokeLinejoin="round"
              />
            </svg>
            <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Fourier</h1>
          </div>
          <p className="max-w-sm text-sm leading-relaxed text-muted sm:text-right">
            Remove background noise from voice recordings. Everything runs in your
            browser, so your files are never uploaded.
          </p>
        </header>
        <VoiceCleaner />
      </div>
    </main>
  );
}