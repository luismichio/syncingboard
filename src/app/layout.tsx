import type { Metadata } from "next";
import Script from "next/script";
import "./globals.css";
import PublicAnalytics from "@/components/PublicAnalytics";

const SITE_URL = "https://www.syncingboard.com";
const isPreviewOrDev = Boolean(process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production");

export const metadata: Metadata = {
  title: "SyncingBoard",
  description:
    "SyncingBoard is a stateless, self-hosted integration that syncs Figma and Penpot frame screenshots into Miro or FigJam in-place with zero duplicates.",
  icons: {
    icon: "/syncingboard_logo.svg",
    shortcut: "/syncingboard_logo.svg",
  },
  metadataBase: new URL(SITE_URL),
  alternates: {
    canonical: "/",
  },
  openGraph: {
    type: "website",
    locale: "en_US",
    siteName: "SyncingBoard",
    title: "SyncingBoard — Stateless Design-Board Pipeline",
    description:
      "A database-free, self-hosted integration that syncs Figma and Penpot frame screenshots into Miro or FigJam in-place with zero duplicates.",
    url: SITE_URL,
    images: [
      {
        url: "/syncingboard_logo_color.svg",
        width: 480,
        height: 480,
        alt: "SyncingBoard logo",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "SyncingBoard — Stateless Design-Board Pipeline",
    description:
      "A database-free, self-hosted integration that syncs Figma and Penpot frame screenshots into Miro or FigJam in-place with zero duplicates.",
    images: ["/syncingboard_logo_color.svg"],
  },
  keywords: [
    "Figma",
    "Miro",
    "Penpot",
    "sync",
    "design handoff",
    "design-to-whiteboard",
    "self-hosted",
    "open source",
  ],
  robots: isPreviewOrDev
    ? {
        index: false,
        follow: false,
        nocache: true,
        googleBot: {
          index: false,
          follow: false,
        },
      }
    : {
        index: true,
        follow: true,
        googleBot: {
          index: true,
          follow: true,
          "max-video-preview": -1,
          "max-image-preview": "large",
          "max-snippet": -1,
        },
      },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className="h-full antialiased"
      suppressHydrationWarning
    >
      <head>
        {/* Structured data */}
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "WebSite",
              name: "SyncingBoard",
              url: SITE_URL,
              description:
                "A stateless, self-hosted integration that syncs Figma and Penpot frame screenshots into Miro or FigJam in-place with zero duplicates.",
              applicationCategory: "DesignApplication",
              operatingSystem: "All",
            }),
          }}
        />
        <Script
          id="theme-initializer"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{
            __html: `
              (function() {
                try {
                  const saved = localStorage.getItem('theme');
                  if (saved === 'dark' || (!saved && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
                    document.documentElement.classList.add('dark');
                  } else {
                    document.documentElement.classList.add('light');
                  }
                } catch (e) {}
              })();
            `,
          }}
        />
      </head>
      <body className="min-h-full flex flex-col bg-bg-page text-text-page">
        {children}
        <PublicAnalytics />
      </body>
    </html>
  );
}
