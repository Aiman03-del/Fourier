import type { Metadata } from "next";
import { Noto_Sans_Bengali } from "next/font/google";
import "./globals.css";

// বাংলা ফন্ট (বিল্ডের সময় ডাউনলোড হয়ে নিজের সার্ভার থেকেই সার্ভ হয়)
const bengali = Noto_Sans_Bengali({
  subsets: ["bengali", "latin"],
  weight: ["400", "500", "700"],
});

export const metadata: Metadata = {
  title: "ভয়েস নয়েজ রিমুভার",
  description: "ব্রাউজারেই ভয়েস থেকে নয়েজ সরান, কোনো আপলোড ছাড়া।",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="bn">
      <body className={bengali.className}>{children}</body>
    </html>
  );
}