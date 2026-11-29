import { z } from "zod";

const alwaysRequired = [
  "SENTRY_DSN",
  "CRON_SECRET",
  "ABLY_API_KEY",
  "QSTASH_TOKEN",
  "QSTASH_CURRENT_SIGNING_KEY",
  "QSTASH_NEXT_SIGNING_KEY",
  "META_APP_ID",
  "META_APP_SECRET",
  "META_WHATSAPP_SIGNUP_CONFIG_ID",
  "META_WEBHOOK_VERIFY_TOKEN",
  "WHATSAPP_TOKEN_KEY_VERSION",
  "WHATSAPP_TOKEN_KEYS",
];
const modelKeys = ["AI_GATEWAY_API_KEY", "ANTHROPIC_API_KEY"];
const billingRequired = [
  "MERCADO_PAGO_ACCESS_TOKEN",
  "MERCADO_PAGO_PUBLIC_KEY",
  "MERCADO_PAGO_WEBHOOK_SECRET",
];

type Variables = Record<string, string | undefined>;

const requiredNames = (variables: Variables) => {
  if (variables.VERCEL_ENV !== "production") return [];
  const billing = z.stringbool().safeParse(variables.BILLING_ENABLED);
  return [
    ...alwaysRequired,
    // Either is enough. With neither, both are named.
    ...(modelKeys.some((name) => variables[name]) ? [] : modelKeys),
    ...(billing.success && billing.data ? billingRequired : []),
  ];
};

// Makes the optional variables production needs required there (#281), so a
// missing or misspelled name stops the deployment instead of switching a
// feature off. Elsewhere they stay optional. The type keeps them optional,
// because code runs in every environment.
export const requireInProduction = <Shape extends z.ZodRawShape>(
  shape: Shape,
  variables: Variables,
): Shape => {
  const required = requiredNames(variables).map((name) => {
    const schema = shape[name];
    return [name, schema instanceof z.ZodOptional ? schema.unwrap() : schema];
  });
  return { ...shape, ...Object.fromEntries(required) };
};
