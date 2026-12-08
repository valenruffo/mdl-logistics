export type AuthCheck = () => Promise<unknown | null>;
export type ApiFetch = (request: Request) => Response | Promise<Response>;

export interface ApiGuardDependencies {
  auth: AuthCheck;
  fetchApi: ApiFetch;
}

/** Auth.js's own routes must stay reachable without a session. */
export function isAuthApiPath(pathname: string): boolean {
  return pathname === "/api/auth" || pathname.startsWith("/api/auth/");
}

/**
 * Guards the Hono catch-all. The proxy already rejects unauthenticated API
 * requests, but the route checks again so `/api/*` cannot become public if the
 * matcher is ever changed. Auth.js routes are matched separately by Next and
 * are also explicitly allowed here.
 */
export async function handleApiRequest(
  request: Request,
  deps: ApiGuardDependencies,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (isAuthApiPath(pathname)) return deps.fetchApi(request);

  let session: unknown = null;
  try {
    session = await deps.auth();
  } catch {
    // Fail closed: an auth/configuration failure must not expose the API.
    session = null;
  }

  if (session === null || session === undefined) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  return deps.fetchApi(request);
}