import type { Metadata } from "next";
import Link from "next/link";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "MDL · Envíos",
  description: "Panel operativo de corridas de envío",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
      lang="es"
    >
      <body className="min-h-full flex flex-col bg-background text-foreground">
        <header className="border-b">
          <nav className="mx-auto flex w-full max-w-7xl items-center gap-5 px-4 py-3 text-sm">
            <span className="font-semibold">MDL</span>
            <Link className="hover:underline" href="/">
              Encolar
            </Link>
            <Link className="hover:underline" href="/runs">
              Corridas
            </Link>
            <Link className="hover:underline" href="/session">
              Sesión
            </Link>
          </nav>
        </header>
        {children}
      </body>
    </html>
  );
}