import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";
import { isUsSentryDsn } from "@/platform/diagnostics";
import { requireInProduction } from "@/platform/production-env";
import { isGraphApiOrigin } from "@/platform/whatsapp";

export const env = createEnv({
  // An empty value counts as unset, so the browser suite can switch off an
  // optional service that a developer's .env configures.
  emptyStringAsUndefined: true,
  /*
   * Serverside Environment variables, not available on the client.
   * Will throw if you access these variables on the client.
   */
  server: requireInProduction(
    {
      DATABASE_URL: z.string().min(1),
      BETTER_AUTH_SECRET: z.string().min(1),
      APP_URL: z.url(),
      RESEND_API_KEY: z.string().min(1),
      // Verified Resend sender, e.g. "ClickStudio Bots <convites@example.com>".
      EMAIL_FROM: z.string().min(1),
      ABLY_API_KEY: z.string().min(1).optional(),
      META_APP_ID: z.string().regex(/^\d+$/).optional(),
      META_APP_SECRET: z.string().min(1).optional(),
      META_WHATSAPP_SIGNUP_CONFIG_ID: z.string().regex(/^\d+$/).optional(),
      META_GRAPH_API_VERSION: z
        .string()
        .regex(/^v\d+\.\d+$/)
        .default("v26.0"),
      // Replaces https://graph.facebook.com. Only the browser suite sets it, to
      // a local fake (docs/browser-tests.md). An origin other than Meta's or a
      // loopback address fails validation, so the app does not start.
      META_GRAPH_API_URL: z
        .url()
        .refine(isGraphApiOrigin, "The Graph API origin must be Meta's or a loopback address")
        .transform((url) => url.replace(/\/+$/, ""))
        .optional(),
      WHATSAPP_TOKEN_KEY_VERSION: z.string().min(1).optional(),
      WHATSAPP_TOKEN_KEYS: z.string().min(1).optional(),
      // The token Meta echoes in the webhook verification handshake.
      META_WEBHOOK_VERIFY_TOKEN: z.string().min(16).optional(),
      // QStash's US East region, beside Vercel iad1 and Neon us-east. Tokens
      // and signing keys are per region, so they must come from this one.
      QSTASH_URL: z.url().default("https://qstash-us-east-1.upstash.io"),
      QSTASH_TOKEN: z.string().min(1).optional(),
      QSTASH_CURRENT_SIGNING_KEY: z.string().min(1).optional(),
      QSTASH_NEXT_SIGNING_KEY: z.string().min(1).optional(),
      SENTRY_DSN: z.url().refine(isUsSentryDsn, "Sentry requires a US project DSN").optional(),
      CRON_SECRET: z.string().min(16).optional(),
      ANTHROPIC_API_KEY: z.string().min(1).optional(),
      AI_GATEWAY_API_KEY: z.string().min(1).optional(),
      AI_MODEL_ID: z.string().trim().min(1).optional(),
      // Tenant billing (ADR 0012). Off in production until launch; dev and
      // preview run with it on and Mercado Pago test credentials.
      BILLING_ENABLED: z.stringbool().default(false),
      // The shapes catch a public key and access token pasted into each other's
      // place: a public key is a prefixed UUID, an access token is not.
      MERCADO_PAGO_ACCESS_TOKEN: z
        .string()
        .regex(/^(APP_USR|TEST)-\d+-/, "Expected a Mercado Pago access token")
        .optional(),
      MERCADO_PAGO_PUBLIC_KEY: z
        .string()
        .regex(/^(APP_USR|TEST)-[0-9a-f]{8}-[0-9a-f]{4}-/, "Expected a Mercado Pago public key")
        .optional(),
      // Secret signature of the app's webhook, for checking `x-signature`.
      MERCADO_PAGO_WEBHOOK_SECRET: z.string().min(1).optional(),
    },
    process.env,
  ),
  // Names and reasons only: a build log must never show a value.
  onValidationError: (issues) => {
    for (const { path, message } of issues) console.error(`${String(path?.[0])}: ${message}`);
    const names = new Set(issues.map(({ path }) => String(path?.[0])));
    throw new Error(`Invalid environment variables: ${[...names].join(", ")}`);
  },
  runtimeEnv: {
    DATABASE_URL: process.env.DATABASE_URL,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    APP_URL: process.env.APP_URL,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    ABLY_API_KEY: process.env.ABLY_API_KEY,
    META_APP_ID: process.env.META_APP_ID,
    META_APP_SECRET: process.env.META_APP_SECRET,
    META_WHATSAPP_SIGNUP_CONFIG_ID: process.env.META_WHATSAPP_SIGNUP_CONFIG_ID,
    META_GRAPH_API_VERSION: process.env.META_GRAPH_API_VERSION,
    META_GRAPH_API_URL: process.env.META_GRAPH_API_URL,
    WHATSAPP_TOKEN_KEY_VERSION: process.env.WHATSAPP_TOKEN_KEY_VERSION,
    WHATSAPP_TOKEN_KEYS: process.env.WHATSAPP_TOKEN_KEYS,
    META_WEBHOOK_VERIFY_TOKEN: process.env.META_WEBHOOK_VERIFY_TOKEN,
    QSTASH_URL: process.env.QSTASH_URL,
    QSTASH_TOKEN: process.env.QSTASH_TOKEN,
    QSTASH_CURRENT_SIGNING_KEY: process.env.QSTASH_CURRENT_SIGNING_KEY,
    QSTASH_NEXT_SIGNING_KEY: process.env.QSTASH_NEXT_SIGNING_KEY,
    SENTRY_DSN: process.env.SENTRY_DSN,
    CRON_SECRET: process.env.CRON_SECRET,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY,
    AI_MODEL_ID: process.env.AI_MODEL_ID,
    BILLING_ENABLED: process.env.BILLING_ENABLED,
    MERCADO_PAGO_ACCESS_TOKEN: process.env.MERCADO_PAGO_ACCESS_TOKEN,
    MERCADO_PAGO_PUBLIC_KEY: process.env.MERCADO_PAGO_PUBLIC_KEY,
    MERCADO_PAGO_WEBHOOK_SECRET: process.env.MERCADO_PAGO_WEBHOOK_SECRET,
  },
});
