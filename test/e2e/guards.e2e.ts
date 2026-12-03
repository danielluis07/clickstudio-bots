import { appUrl } from "./environment";
import { expect, test } from "./test";

for (const path of ["/painel", "/admin"]) {
  test(`a signed-out visit to ${path} redirects to /entrar`, async ({ page }) => {
    await page.goto(path);

    await expect(page).toHaveURL(`/entrar?voltar=${encodeURIComponent(path)}`);
    await expect(page.getByRole("button", { name: "Entrar" })).toBeVisible();
  });

  // A forged cookie passes the optimistic proxy (ADR 0004); the page's own
  // guard must still refuse it, and the cookie is deleted on the way to
  // sign-in so the next visit is redirected by the proxy before rendering.
  test(`a forged session cookie on ${path} is refused by the page guard`, async ({ page }) => {
    const context = page.context();
    await context.addCookies([
      { name: "better-auth.session_token", value: "forjado.assinatura", url: appUrl },
    ]);
    await page.goto(path);

    await expect(page).toHaveURL(`/entrar?voltar=${encodeURIComponent(path)}`);
    await expect(page.getByRole("button", { name: "Entrar" })).toBeVisible();
    expect(
      (await context.cookies(appUrl)).filter((cookie) => cookie.name.includes("session_token")),
    ).toEqual([]);

    const nextVisit = await page.request.get(path, { maxRedirects: 0 });
    expect(nextVisit.status()).toBe(307);
  });
}
