import { describe, expect, test } from "bun:test";
import { requestedPath, safeReturnPath, signedOutPath } from "@/server/auth/redirects";

describe("where a guard sends someone without a valid session", () => {
  test("goes straight to sign-in when there is no session cookie", () => {
    expect(signedOutPath("/painel/conversas?filtro=aguardando", { hasSessionCookie: false })).toBe(
      "/entrar?voltar=%2Fpainel%2Fconversas%3Ffiltro%3Daguardando",
    );
  });

  test("clears a leftover session cookie first, keeping the return path", () => {
    expect(signedOutPath("/admin", { hasSessionCookie: true })).toBe(
      "/sessao-expirada?voltar=%2Fadmin",
    );
  });

  test("omits the return path when the requested page is unknown", () => {
    expect(signedOutPath(null, { hasSessionCookie: false })).toBe("/entrar");
    expect(signedOutPath(null, { hasSessionCookie: true })).toBe("/sessao-expirada");
  });
});

describe("requested path", () => {
  test("keeps the query but drops the router's internal parameter", () => {
    expect(requestedPath(new URL("http://localhost/painel?filtro=aguardando&_rsc=x1"))).toBe(
      "/painel?filtro=aguardando",
    );
    expect(requestedPath(new URL("http://localhost/painel?_rsc=x1"))).toBe("/painel");
  });
});

describe("return path after signing in", () => {
  test("keeps a path inside the app, with its query", () => {
    expect(safeReturnPath("/admin")).toBe("/admin");
    expect(safeReturnPath("/painel/conversas?filtro=aguardando")).toBe(
      "/painel/conversas?filtro=aguardando",
    );
  });

  test("falls back to the dashboard for anything that could leave the app", () => {
    for (const value of [
      null,
      "",
      "https://evil.example/painel",
      "//evil.example/painel",
      "/\\evil.example",
      "javascript:alert(1)",
      "painel",
    ]) {
      expect(safeReturnPath(value)).toBe("/painel");
    }
  });
});
