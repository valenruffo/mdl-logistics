import NextAuth from "next-auth";
import Cognito from "next-auth/providers/cognito";

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    Cognito({
      clientId: process.env.COGNITO_CLIENT_ID,
      clientSecret: process.env.COGNITO_CLIENT_SECRET,
      issuer: process.env.COGNITO_ISSUER,
    }),
  ],
  session: { strategy: "jwt" },
  pages: { signIn: "/signin" },
  callbacks: {
    authorized({ auth, request }) {
      const { pathname } = request.nextUrl;

      // Auth.js's own endpoints (sign-in, callback, session, csrf) are public.
      if (pathname === "/api/auth" || pathname.startsWith("/api/auth/")) {
        return true;
      }
      if (auth) return true;

      if (pathname.startsWith("/api/")) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }

      // Auth.js redirects this to `pages.signIn`.
      return false;
    },
  },
});