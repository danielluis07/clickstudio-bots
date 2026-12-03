import { getSessionCookie } from "better-auth/cookies";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { db } from "@/db";
import { resolveTenantScope } from "@/modules/tenancy";
import { auth } from "@/server/auth/auth";
import { returnPathHeader, safeReturnPath, signedOutPath } from "@/server/auth/redirects";

// The authoritative checks behind `proxy.ts`, which only looks for a cookie.
// Call one at the top of every protected page (its segment needs a
// `loading.tsx`) and in every Server Action; never rely on a layout, which
// does not re-run on navigation.

// One session lookup per request, however many components ask for it.
export const getCurrentSession = cache(async () =>
  auth.api.getSession({ headers: await headers() }),
);

export const requireAuth = async () => {
  const session = await getCurrentSession();
  if (!session) {
    const requestHeaders = await headers();
    redirect(
      signedOutPath(requestHeaders.get(returnPathHeader), {
        hasSessionCookie: getSessionCookie(requestHeaders) !== null,
      }),
    );
  }
  return session;
};

// For pages a signed-in person has no reason to see, like the sign-in form:
// send them on to where they were going, or to their dashboard.
export const redirectIfSignedIn = async (returnTo?: string | null) => {
  const session = await getCurrentSession();
  if (session) redirect(safeReturnPath(returnTo, session.user.role));
};

// Non-admins get a 404 so the surface is not advertised.
export const requireAdmin = async () => {
  const session = await requireAuth();
  if (session.user.role !== "admin") notFound();
  return session;
};

// Session plus authorized membership. The Tenant comes from the server-side
// session and is re-checked against `member`, never taken from the request.
export const requireTenantScope = async () => {
  const { user, session } = await requireAuth();
  const scope = await resolveTenantScope(db, {
    userId: user.id,
    activeTenantId: session.activeOrganizationId,
  });
  if (scope) return scope;
  if (user.role === "admin") redirect("/admin");
  notFound();
};
