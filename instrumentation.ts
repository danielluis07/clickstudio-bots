import type { Instrumentation } from "next";

export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  // Every route runs on Node; the Sentry adapter does not load on Edge.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { handleRequestError } = await import("@/server/request-error-handler");
    handleRequestError(...args);
  }
};
