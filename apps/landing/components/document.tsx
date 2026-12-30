import type { Metadata } from "next";
import type { ReactNode } from "react";
import localFont from "next/font/local";
import type { LandingCopy } from "@/content/types";
import { siteUrl } from "@/lib/site";
import "./iso/iso.css";
import "../app/globals.css";

const geist = localFont({
  src: "../fonts/geist-latin.woff2",
  variable: "--font-geist",
  weight: "100 900",
  display: "swap",
});

const geistMono = localFont({
  src: "../fonts/geist-mono-latin.woff2",
  variable: "--font-geist-mono",
  weight: "100 900",
  display: "swap",
});

/** Each language has its own root layout: the document has to say its language in the
 * HTML that is served, not after a script runs. */
export function Document({ lang, children }: { lang: LandingCopy["lang"]; children: ReactNode }) {
  return (
    <html lang={lang} className={`${geist.variable} ${geistMono.variable}`}>
      <body className="min-h-screen bg-black font-sans antialiased">{children}</body>
    </html>
  );
}

export const pageMetadata = (copy: LandingCopy, path: "/" | "/en"): Metadata => ({
  metadataBase: siteUrl(process.env),
  title: copy.meta.title,
  description: copy.meta.description,
  alternates: { canonical: path, languages: { es: "/", en: "/en", "x-default": "/" } },
});
