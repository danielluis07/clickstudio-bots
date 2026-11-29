import type { Instrumentation } from "next";
import { waitUntil } from "@vercel/functions";
import { diagnostics } from "@/server/diagnostics";
import { createRequestErrorReporter } from "@/server/request-errors";

const reportRequestError = createRequestErrorReporter(diagnostics);

// Next does not await this for a page, so `waitUntil` keeps the instance
// alive until Sentry answers. No response waits on Sentry.
export const handleRequestError = (...args: Parameters<Instrumentation.onRequestError>) =>
  waitUntil(reportRequestError(...args));
