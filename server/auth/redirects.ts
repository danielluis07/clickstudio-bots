export const signInPath = "/entrar";
export const signedInHomePath = "/painel";
export const returnToParam = "voltar";
export const expiredSessionPath = "/sessao-expirada";

// Set by the proxy on protected requests, so a guard that finds no session
// can send the visitor back to the page they were opening after sign-in.
export const returnPathHeader = "x-clickstudio-return-path";

const parseBase = "http://app.invalid";

// Only same-origin paths survive, so the parameter cannot become an open redirect.
export const safeReturnPath = (value: string | null | undefined, role?: string | null) => {
  const homePath = role === "admin" ? "/admin" : signedInHomePath;
  if (!value?.startsWith("/")) return homePath;
  const url = new URL(value, parseBase);
  if (url.origin !== parseBase) return homePath;
  // Going through a Tenant page would stream its sidebar before the admin
  // redirect. Choose the administration area before rendering either shell.
  if (role === "admin" && (url.pathname === "/painel" || url.pathname.startsWith("/painel/"))) {
    return homePath;
  }
  return `${url.pathname}${url.search}`;
};

// The path and query a visitor asked for, without the router's internal
// `_rsc` cache-busting parameter.
export const requestedPath = (url: URL) => {
  const search = new URLSearchParams(url.search);
  search.delete("_rsc");
  const query = search.toString();
  return query ? `${url.pathname}?${query}` : url.pathname;
};

// Where to send someone without a valid session. A session cookie that is
// still present is stale or forged: it goes through `expiredSessionPath`
// first, which deletes it, so next time the proxy redirects before rendering.
export const signedOutPath = (
  returnTo: string | null | undefined,
  { hasSessionCookie }: { hasSessionCookie: boolean },
) => {
  const path = hasSessionCookie ? expiredSessionPath : signInPath;
  if (!returnTo) return path;
  return `${path}?${new URLSearchParams({ [returnToParam]: returnTo })}`;
};
