import type { Instrumentation } from "next";
import { reportError, type Diagnostics } from "@/platform/diagnostics";

const digestOf = (error: unknown) =>
  error && typeof error === "object" && "digest" in error && typeof error.digest === "string"
    ? error.digest
    : undefined;

// Reports what a page, a Server Action, a route handler or the proxy threw
// and nothing caught. Routes that record their own failures answer instead of
// throwing, so they never get here.
//
// Next can hand one failure over twice: as it was thrown, and as the copy
// React made of it, with the same digest. Both come with the request's own
// headers object, which tells requests apart; its content is never read.
export const createRequestErrorReporter = (diagnostics: Diagnostics) => {
  const reported = new WeakSet<object>();
  const digests = new WeakMap<object, Set<string>>();

  const isRepeat = (error: unknown, request: object, digest: string | undefined) => {
    if (error && typeof error === "object") {
      if (reported.has(error)) return true;
      reported.add(error);
    }
    if (!digest) return false;
    const seen = digests.get(request) ?? new Set<string>();
    digests.set(request, seen);
    if (seen.has(digest)) return true;
    seen.add(digest);
    return false;
  };

  return async (
    error: unknown,
    request: Parameters<Instrumentation.onRequestError>[1],
    context: Parameters<Instrumentation.onRequestError>[2],
  ) => {
    const digest = digestOf(error);
    // redirect() and notFound() travel as errors, but they are answers.
    if (digest?.startsWith("NEXT_")) return;
    if (isRepeat(error, request.headers, digest)) return;
    await reportError(diagnostics, "request_failed", error, {
      operation: context.routeType,
      digest,
    });
  };
};
