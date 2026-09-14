import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";
import { ThemeProviderScript } from "@/components/miraje/theme-script";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Miraje — AI Workspace",
  description:
    "Miraje is a self-hosted AI workspace for chat, research, documents, notes, tasks, calendar, gallery, and memory. Minimal, elegant, yours.",
  keywords: [
    "Miraje",
    "AI workspace",
    "self-hosted",
    "chat",
    "deep research",
    "documents",
    "notes",
    "tasks",
  ],
  authors: [{ name: "Miraje" }],
  icons: {
    icon: "/miraje-logo.png",
    apple: "/miraje-logo.png",
  },
  manifest: "/manifest.json",
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#181614" },
    { media: "(prefers-color-scheme: light)", color: "#f8f6f2" },
  ],
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <ThemeProviderScript />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased bg-background text-foreground`}
      >
        {children}
        <Toaster />
      </body>
    </html>
  );
}
