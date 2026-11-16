import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Analytics } from "@vercel/analytics/react";
import { SpeedInsights } from "@vercel/speed-insights/next"
import { ClerkProvider } from '@clerk/nextjs'

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
  display: "swap",
  preload: true,
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
  display: "swap",
  preload: true,
});

export const metadata: Metadata = {
  title: "Flow-Pilot",
  description: "Flow-Pilot is a comprehensive inventory & order management system that helps you manage your inventory in real-time.",
};

const localization = {
  signIn: {
    start: {
      title: "Sign in to Flow-Pilot",
      subtitle: "to continue to Flow-Pilot",
    },
  },
  signUp: {
    start: {
      title: "Create your Flow-Pilot account",
      subtitle: "to continue to Flow-Pilot",
    },
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <ClerkProvider localization={localization}>
      <html lang="en">
        <body
          className={`${geistSans.variable} ${geistMono.variable} antialiased bg-[#08080A] text-zinc-100 min-h-screen overflow-y-auto`}
        >
          <div className="min-h-screen flex flex-col">
            {children}
          </div>
          <Analytics />
          <SpeedInsights />
        </body>
      </html>
    </ClerkProvider>
  );
}