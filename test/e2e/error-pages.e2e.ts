import { expect, signIn, test, withTableMissing } from "./test";

test("an unmatched URL shows the pt-BR 404 with a way back", async ({ page }) => {
  const response = await page.goto("/pagina-que-nao-existe");

  expect(response?.status()).toBe(404);
  await expect(page).toHaveTitle(/Página não encontrada/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Página não encontrada");
  await page.getByRole("link", { name: "Ir para o painel" }).click();
  // Signed out, the dashboard's own redirect leads to the sign-in page.
  await expect(page).toHaveURL("/entrar?voltar=%2Fpainel");
});

test("a notFound() page shows the pt-BR 404", async ({ page, fixtures }) => {
  await signIn(page, fixtures.alfa.ownerEmail, fixtures.password);
  await expect(page).toHaveURL("/painel");
  // Only a platform administrator may see it; everyone else gets notFound().
  await page.goto("/admin");

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Página não encontrada");
});

test("a notFound() dashboard page keeps the sidebar, so the person can sign out", async ({
  page,
  fixtures,
}) => {
  await signIn(page, fixtures.beta.ownerEmail, fixtures.password);
  await expect(page).toHaveURL("/painel");
  // Billing is off, so this page is not found.
  await page.goto("/painel/assinatura");

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Página não encontrada");
  await expect(page.getByRole("button", { name: "Sair" })).toBeVisible();
});

test("a failed dashboard page keeps the sidebar, and Tentar de novo recovers", async ({
  page,
  fixtures,
}) => {
  await signIn(page, fixtures.alfa.ownerEmail, fixtures.password);
  await expect(page).toHaveURL("/painel");
  const failed = page.getByRole("heading", { level: 1, name: "Algo deu errado" });

  // Only Configurações reads this table, so the rest of the dashboard works.
  await withTableMissing("legal_acceptance", async () => {
    await page.goto("/painel/configuracoes");
    await expect(failed).toBeVisible();
    await expect(page.getByText(/^Código do erro: \d+$/)).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Navegação do painel" })).toBeVisible();
    await expect(page.getByTitle(fixtures.alfa.name)).toBeVisible();

    await page.getByRole("button", { name: "Tentar de novo" }).click();
    await expect(page.getByRole("button", { name: "Tentar de novo" })).toBeEnabled();
    await expect(failed).toBeVisible();
  });

  await page.getByRole("button", { name: "Tentar de novo" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Configurações" })).toBeVisible();
  await expect(failed).toHaveCount(0);
});
