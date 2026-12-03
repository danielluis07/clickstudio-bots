import { getSessionCookie } from "better-auth/cookies";
import { type NextRequest, NextResponse } from "next/server";
import { requestedPath, returnPathHeader, signedOutPath } from "@/server/auth/redirects";

/**
 * Cheap cookie presence check so signed-out visitors are redirected before a
 * render is wasted. This is NOT authorization: it never validates the session,
 * the platform role or Tenant membership. Every protected page and Server
 * Action still calls a guard from `@/server/auth/guards`. See ADR 0004.
 */
export function proxy(request: NextRequest) {
  const returnTo = requestedPath(request.nextUrl);

  if (getSessionCookie(request)) {
    // Overwritten on every request, so a client cannot choose it here.
    const headers = new Headers(request.headers);
    headers.set(returnPathHeader, returnTo);
    return NextResponse.next({ request: { headers } });
  }

  const signInUrl = new URL(signedOutPath(returnTo, { hasSessionCookie: false }), request.url);
  return NextResponse.redirect(signInUrl);
}

export const config = {
  matcher: ["/admin/:path*", "/painel/:path*"],
};
