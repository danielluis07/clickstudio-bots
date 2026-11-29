import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

const always = {
  DATABASE_URL: "postgres://app:valor-secreto@localhost:5432/app",
  BETTER_AUTH_SECRET: "valor-secreto-auth",
  APP_URL: "https://app.example.com",
  RESEND_API_KEY: "valor-secreto-resend",
  EMAIL_FROM: "App <app@example.com>",
};

const production = {
  SENTRY_DSN: "https://valorsecreto@o123.ingest.us.sentry.io/456",
  CRON_SECRET: "valor-secreto-cron-secret",
  ABLY_API_KEY: "valor-secreto-ably",
  QSTASH_TOKEN: "valor-secreto-qstash",
  QSTASH_CURRENT_SIGNING_KEY: "valor-secreto-current",
  QSTASH_NEXT_SIGNING_KEY: "valor-secreto-next",
  META_APP_ID: "7123456",
  META_APP_SECRET: "valor-secreto-meta",
  META_WHATSAPP_SIGNUP_CONFIG_ID: "7123457",
  META_WEBHOOK_VERIFY_TOKEN: "valor-secreto-verify-token",
  WHATSAPP_TOKEN_KEY_VERSION: "valor-secreto-version",
  WHATSAPP_TOKEN_KEYS: "valor-secreto-keys",
};

const mercadoPago = {
  MERCADO_PAGO_ACCESS_TOKEN: "APP_USR-123-valor-secreto",
  MERCADO_PAGO_PUBLIC_KEY: "APP_USR-0123abcd-0123-valor-secreto",
  MERCADO_PAGO_WEBHOOK_SECRET: "valor-secreto-webhook",
};

const gateway = { AI_GATEWAY_API_KEY: "valor-secreto-gateway" };
const anthropic = { ANTHROPIC_API_KEY: "valor-secreto-anthropic" };

// The environment is read when the file is imported, so each case imports it
// in its own process, away from a developer's `.env`.
const start = (variables: Record<string, string>) => {
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `await import(${JSON.stringify(join(process.cwd(), "platform/env.ts"))})`,
    ],
    {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...variables },
      stderr: "pipe",
      stdout: "pipe",
    },
  );
  return { ok: child.exitCode === 0, output: `${child.stdout}${child.stderr}` };
};

const without = (variables: Record<string, string>, name: string) =>
  Object.fromEntries(Object.entries(variables).filter(([key]) => key !== name));

const named = (output: string) =>
  output
    .match(/Invalid environment variables: ([A-Z_, ]+)/)?.[1]
    .trim()
    .split(", ");

describe("production environment", () => {
  const base = { ...always, VERCEL_ENV: "production" };
  const complete = { ...base, ...production, ...gateway };

  test("starts with everything production needs", () => {
    expect(start(complete)).toEqual({ ok: true, output: "" });
  });

  for (const name of Object.keys(production))
    test(`refuses to start without ${name} and names only it`, () => {
      const { ok, output } = start(without(complete, name));
      expect(ok).toBe(false);
      expect(named(output)).toEqual([name]);
    });

  test("names every missing variable at once, with an empty one counted as missing", () => {
    const { ok, output } = start({ ...without(base, "EMAIL_FROM"), SENTRY_DSN: "" });
    expect(ok).toBe(false);
    expect(named(output)?.toSorted()).toEqual(
      [
        "EMAIL_FROM",
        "AI_GATEWAY_API_KEY",
        "ANTHROPIC_API_KEY",
        ...Object.keys(production),
      ].toSorted(),
    );
  });

  test("either Model key is enough, and at least one is required", () => {
    expect(start({ ...base, ...production, ...anthropic }).ok).toBe(true);
    const { ok, output } = start({ ...base, ...production, AI_GATEWAY_API_KEY: "" });
    expect(ok).toBe(false);
    expect(named(output)?.toSorted()).toEqual(["AI_GATEWAY_API_KEY", "ANTHROPIC_API_KEY"]);
  });

  test("Mercado Pago is required only with billing on", () => {
    expect(start({ ...complete, BILLING_ENABLED: "false" }).ok).toBe(true);
    const billing = { ...complete, BILLING_ENABLED: "true", ...mercadoPago };
    expect(start(billing).ok).toBe(true);
    for (const name of Object.keys(mercadoPago))
      expect(named(start(without(billing, name)).output)).toEqual([name]);
  });

  test("the error carries no value, whether a variable is missing or malformed", () => {
    const { ok, output } = start({
      ...without(complete, "CRON_SECRET"),
      META_APP_ID: "valor-secreto-malformado",
      SENTRY_DSN: "https://valor-secreto.example.com",
      BILLING_ENABLED: "valor-secreto",
      MERCADO_PAGO_ACCESS_TOKEN: "valor-secreto-token",
    });
    expect(ok).toBe(false);
    expect(named(output)?.toSorted()).toEqual([
      "BILLING_ENABLED",
      "CRON_SECRET",
      "MERCADO_PAGO_ACCESS_TOKEN",
      "META_APP_ID",
      "SENTRY_DSN",
    ]);
    for (const secret of ["valor-secreto", "valorsecreto", "7123457"])
      expect(output).not.toContain(secret);
  });
});

test("outside production the optional variables stay optional", () => {
  for (const VERCEL_ENV of ["", "preview", "development"])
    expect(start({ ...always, VERCEL_ENV, BILLING_ENABLED: "true" }).ok).toBe(true);
});
