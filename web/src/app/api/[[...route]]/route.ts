import { auth } from "@/auth";
import { app } from "@/server/api";
import { handleApiRequest } from "@/server/auth-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handler(request: Request): Promise<Response> {
  return handleApiRequest(request, {
    auth: () => auth(),
    fetchApi: (guardedRequest) => app.fetch(guardedRequest),
  });
}

export {
  handler as DELETE,
  handler as GET,
  handler as OPTIONS,
  handler as PATCH,
  handler as POST,
  handler as PUT,
};