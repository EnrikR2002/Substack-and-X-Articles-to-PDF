import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Article → PDF | Substack & X Converter",
  description:
    "Paste a Substack or X (Twitter) article link and download a clean, paginated PDF with all the text and images embedded.",
  keywords: [
    "Substack",
    "Twitter",
    "X",
    "PDF",
    "article converter",
    "save article as PDF",
  ],
  authors: [{ name: "Article to PDF" }],
  openGraph: {
    title: "Article → PDF Converter",
    description:
      "Turn any Substack post or X tweet into a downloadable PDF with images.",
    siteName: "Article → PDF",
    type: "website",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased bg-background text-foreground`}
      >
        {children}
        <Toaster />
      </body>
    </html>
  );
}
