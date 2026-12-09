import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { auth, signOut } from "@/auth";
import { SidebarNav } from "@/components/sidebar-nav";
import { Button } from "@/components/ui/button";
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

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const session = await auth();

  const signOutAction = async () => {
    "use server";
    await signOut({ redirectTo: "/" });
  };

  return (
    <html
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
      lang="es"
    >
      <body className="min-h-full bg-background text-foreground">
        {session ? (
          <div className="flex min-h-screen flex-col md:flex-row">
            <aside className="hidden md:sticky md:top-0 md:flex md:h-screen md:w-60 md:shrink-0 md:flex-col md:border-r md:bg-sidebar md:px-4 md:py-5">
              <div className="px-3 pb-6 text-base font-semibold">
                MDL · Envíos
              </div>
              <SidebarNav orientation="vertical" />
              <form action={signOutAction} className="mt-auto pt-6">
                <Button
                  className="w-full justify-start"
                  size="sm"
                  type="submit"
                  variant="ghost"
                >
                  Salir
                </Button>
              </form>
            </aside>

            <div className="flex min-w-0 flex-1 flex-col">
              <header className="border-b bg-sidebar md:hidden">
                <div className="flex items-center justify-between gap-3 px-4 pt-3">
                  <span className="font-semibold">MDL · Envíos</span>
                  <form action={signOutAction}>
                    <Button size="sm" type="submit" variant="ghost">
                      Salir
                    </Button>
                  </form>
                </div>
                <div className="px-4 py-2">
                  <SidebarNav orientation="horizontal" />
                </div>
              </header>
              {children}
            </div>
          </div>
        ) : (
          <div className="flex min-h-screen flex-col">{children}</div>
        )}
      </body>
    </html>
  );
}
