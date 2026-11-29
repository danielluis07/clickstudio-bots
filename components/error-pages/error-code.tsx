// Next's digest of a server error, which the server's log and the Sentry event
// also carry. An error thrown in the browser has none.
export function ErrorCode({ error }: { error: unknown }) {
  const digest = error instanceof Error && "digest" in error ? error.digest : undefined;
  if (typeof digest !== "string" || !digest) return null;

  return <p className="text-xs text-muted-foreground">Código do erro: {digest}</p>;
}
