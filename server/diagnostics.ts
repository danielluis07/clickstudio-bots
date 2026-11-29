import { env } from "@/platform/env";
import { createDiagnostics } from "@/platform/sentry";

// Apart from `services.ts`, so `instrumentation.ts` can report a failure
// without building every service first.
export const diagnostics = createDiagnostics({ dsn: env.SENTRY_DSN });
