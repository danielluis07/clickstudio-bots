import { getCookies, SECURE_COOKIE_PREFIX, stripSecureCookiePrefix } from "better-auth/cookies";
import { NextResponse } from "next/server";
import type { createAuth } from "@/server/auth/create-auth";
import { returnToParam, safeReturnPath, signedOutPath } from "@/server/auth/redirects";

type Auth = ReturnType<typeof createAuth>;

// The Location is relative for the same reason as in `root-redirect.ts`.
const redirectTo = (path: string) =>
  new NextResponse(null, { status: 307, headers: { Location: path } });

// A guard lands here when the request carried a session cookie that Better
// Auth rejected. A Server Component cannot delete cookies, so this route does
// it and continues to sign-in; from then on the proxy redirects before any
// render. The session is checked again first, so a link to this route cannot
// sign out someone whose session is valid.
export const clearExpiredSession = async (auth: Auth, request: Request) => {
  const returnTo = new URL(request.url).searchParams.get(returnToParam);
  const session = await auth.api.getSession({ headers: request.headers });
  if (session) return redirectTo(safeReturnPath(returnTo, session.user.role));

  const response = redirectTo(
    signedOutPath(returnTo && safeReturnPath(returnTo), { hasSessionCookie: false }),
  );
  // The proxy accepts the session cookie with or without the `__Secure-`
  // prefix, and which one a browser holds depends on the URL it signed in on
  // (an https tunnel or plain localhost), so both spellings go.
  for (const { name, attributes } of Object.values(getCookies(auth.options))) {
    const plainName = stripSecureCookiePrefix(name);
    for (const [cookieName, secure] of [
      [`${SECURE_COOKIE_PREFIX}${plainName}`, true],
      [plainName, false],
    ] as const) {
      response.cookies.set(cookieName, "", {
        path: attributes.path,
        domain: attributes.domain,
        secure,
        httpOnly: true,
        sameSite: "lax",
        maxAge: 0,
      });
    }
  }
  return response;
};
