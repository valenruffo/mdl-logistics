import NextAuth, { type Session } from "next-auth";
import Cognito from "next-auth/providers/cognito";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Public origin used for sign-in redirects. Amplify exposes AUTH_URL; when it
 * is absent, fall back to the proxy's forwarded headers and then to the
 * request origin seen by Next.
 */
export function publicOrigin(request: NextRequest): string {
  const authUrl = process.env.AUTH_URL;
  if (authUrl) return new URL(authUrl).origin;

  const forwardedProto = request.headers.get("x-forwarded-proto");
  const forwardedHost = request.headers.get("x-forwarded-host");
  if (forwardedProto && forwardedHost) {
    return new URL(`${forwardedProto}://${forwardedHost}`).origin;
  }

  return request.nextUrl.origin;
}

export function authorized({
  auth,
  request,
}: {
  auth: Session | null;
  request: NextRequest;
}): boolean | Response {
  const { pathname, search } = request.nextUrl;

  // Auth.js's own endpoints (sign-in, callback, session, csrf) are public.
  if (pathname === "/api/auth" || pathname.startsWith("/api/auth/")) {
    return true;
  }
  if (auth) return true;

  if (pathname.startsWith("/api/")) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  // Build the callback from URL path components so user-controlled input
  // cannot turn it into a cross-origin (open) redirect.
  const base = publicOrigin(request);
  const callbackUrl = new URL(base);
  callbackUrl.pathname = pathname;
  callbackUrl.search = search;

  const signIn = new URL("/signin", base);
  signIn.search = new URLSearchParams({
    callbackUrl: callbackUrl.toString(),
  }).toString();

  return NextResponse.redirect(signIn);
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  trustHost: true,
  providers: [
    Cognito({
      clientId: process.env.COGNITO_CLIENT_ID,
      clientSecret: process.env.COGNITO_CLIENT_SECRET,
      issuer: process.env.COGNITO_ISSUER,
    }),
  ],
  session: { strategy: "jwt" },
  pages: { signIn: "/signin" },
  callbacks: { authorized },
});