import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "@/db/database";
import { createPlatformAdmin } from "@/modules/identity";
import { systemClock } from "@/platform/clock";
import { createAuth } from "@/server/auth/create-auth";
import { clearExpiredSession } from "@/server/auth/expired-session";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";

const baseURL = "http://localhost:3000";

let db: Database;
let auth: ReturnType<typeof createAuth>;
let validCookie: string;

const visit = (query: string, cookie?: string) =>
  clearExpiredSession(
    auth,
    new Request(`${baseURL}/sessao-expirada${query}`, {
      headers: cookie ? { cookie } : {},
    }),
  );

const clearedCookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .filter((cookie) => /max-age=0/i.test(cookie))
    .map((cookie) => cookie.split("=")[0]);

afterAll(() => closeTestDatabase(db));

beforeAll(async () => {
  db = await createTestDatabase();
  auth = createAuth({
    db,
    baseURL,
    secret: "test-secret-with-enough-entropy-0123456789",
    clock: systemClock,
  });
  await createPlatformAdmin(db, {
    name: "Daniel Admin",
    email: "admin@clickstudio.example",
    password: "admin-password-123",
  });
  const signedIn = await auth.handler(
    new Request(`${baseURL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseURL },
      body: JSON.stringify({ email: "admin@clickstudio.example", password: "admin-password-123" }),
    }),
  );
  expect(signedIn.status).toBe(200);
  validCookie = signedIn.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
});

describe("expired session cleanup", () => {
  test("deletes a rejected session cookie and continues to sign-in, keeping the return path", async () => {
    const response = await visit(
      "?voltar=%2Fpainel%2Fconversas%3Ffiltro%3Daguardando",
      "better-auth.session_token=forged.signature",
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "/entrar?voltar=%2Fpainel%2Fconversas%3Ffiltro%3Daguardando",
    );
    expect(clearedCookies(response)).toContain("better-auth.session_token");
  });

  test("deletes the session cookie under both names the proxy accepts", async () => {
    const response = await visit("", "__Secure-better-auth.session_token=forged.signature");

    expect(clearedCookies(response)).toEqual(
      expect.arrayContaining(["better-auth.session_token", "__Secure-better-auth.session_token"]),
    );
  });

  test("never signs out a valid session: it goes back where it was going", async () => {
    const response = await visit("?voltar=%2Fadmin", validCookie);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/admin");
    expect(clearedCookies(response)).toEqual([]);
  });

  test("does not pass on a return path that leaves the app", async () => {
    const response = await visit("?voltar=https%3A%2F%2Fevil.example%2Fpainel");

    expect(response.headers.get("location")).toBe("/entrar?voltar=%2Fpainel");
  });

  test("goes to plain sign-in when there is nowhere to return to", async () => {
    const response = await visit("");

    expect(response.headers.get("location")).toBe("/entrar");
  });
});
