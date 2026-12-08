import { auth } from "@/auth";

// `proxy.ts` is Next 16's name for middleware. Auth.js runs its `authorized`
// callback here: pages redirect to the sign-in page and API routes get a 401.
export default auth;

export const config = {
  matcher: [
    "/((?!api/auth(?:/|$)|_next/static|_next/image|favicon.ico|signin(?:/|$)|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};