import { auth } from "@/server/auth/auth";
import { safeReturnPath, signInPath } from "@/server/auth/redirects";

// The bare domain has no page of its own: it opens the dashboard for a valid
// session and the sign-in page for everyone else.
//
// The Location is relative on purpose: behind a tunnel or proxy (ngrok),
// `request.url` in dev reads `https://localhost:3000`, so an absolute URL
// built from it sends the browser to localhost over TLS.
export const redirectFromRoot = async (request: Request) => {
  const session = await auth.api.getSession({ headers: request.headers });
  const path = session ? safeReturnPath(null, session.user.role) : signInPath;
  return new Response(null, { status: 307, headers: { Location: path } });
};
