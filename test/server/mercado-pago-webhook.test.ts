import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { MercadoPagoRequestError } from "@/platform/mercado-pago";
import { createMercadoPagoWebhookRoute } from "@/server/mercado-pago-webhook";
import { createTestDiagnostics } from "@/test/support/diagnostics";

const secret = "webhook-secret";
const url = "https://bots.example.com/api/webhooks/mercado-pago";

// Signs as Mercado Pago does (the manifest is pinned by test/platform/mercado-pago.test.ts).
const sign = (dataId: string | null, requestId = "request-1", ts = "1764590400") => {
  const manifest = `${dataId ? `id:${dataId};` : ""}request-id:${requestId};ts:${ts};`;
  return `ts=${ts},v1=${createHmac("sha256", secret).update(manifest).digest("hex")}`;
};

const setup = (failure: unknown = null, now = new Date("2026-12-01T17:51:47Z")) => {
  const received: { type: string; id: string }[] = [];
  const diagnostics = createTestDiagnostics();
  const route = createMercadoPagoWebhookRoute({
    billing: {
      async receiveNotification(notification) {
        if (failure) throw failure;
        received.push(notification);
      },
    },
    secret,
    diagnostics,
    clock: { now: () => now },
  });
  return { route, received, diagnostics };
};

const notify = (
  route: ReturnType<typeof createMercadoPagoWebhookRoute>,
  { query = "", body = {}, signature }: { query?: string; body?: object; signature: string | null },
) =>
  route.POST(
    new Request(`${url}${query}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "request-1",
        ...(signature ? { "x-signature": signature } : {}),
      },
      body: JSON.stringify(body),
    }),
  );

test("a signed notification is handed to billing by its type and resource id", async () => {
  const { route, received } = setup();
  const response = await notify(route, {
    query: "?data.id=123456&type=payment",
    body: { type: "payment", action: "payment.created", data: { id: "123456" } },
    signature: sign("123456"),
  });
  expect(response.status).toBe(200);
  expect(received).toEqual([{ type: "payment", id: "123456" }]);
});

test("a bad or missing signature is rejected before billing sees it", async () => {
  const { route, received } = setup();
  const body = { type: "payment", data: { id: "123456" } };
  expect(
    (await notify(route, { query: "?data.id=123456", body, signature: sign("999") })).status,
  ).toBe(401);
  expect((await notify(route, { query: "?data.id=123456", body, signature: null })).status).toBe(
    401,
  );
  // Signed for one id, sent for another.
  expect(
    (
      await notify(route, {
        query: "?data.id=654321",
        body: { ...body, data: { id: "654321" } },
        signature: sign("123456"),
      })
    ).status,
  ).toBe(401);
  expect(received).toEqual([]);
});

test("the id comes from data.id in the query, then the body, then a legacy ?id=", async () => {
  const { route, received } = setup();
  await notify(route, {
    body: { type: "subscription_preapproval", data: { id: "2c9380847e9b" } },
    signature: sign("2c9380847e9b"),
  });
  await notify(route, {
    query: "?id=987&topic=payment",
    signature: sign("987"),
  });
  expect(received).toEqual([
    { type: "subscription_preapproval", id: "2c9380847e9b" },
    { type: "payment", id: "987" },
  ]);
});

test("a signed notification without a resource is acknowledged and ignored", async () => {
  const { route, received } = setup();
  expect((await notify(route, { body: { type: "payment" }, signature: sign(null) })).status).toBe(
    200,
  );
  expect(received).toEqual([]);
});

test("a failure answers 500 so Mercado Pago retries, and is reported", async () => {
  const { route, diagnostics } = setup(new Error("Mercado Pago unavailable"));
  const response = await notify(route, {
    query: "?data.id=123456&type=payment",
    signature: sign("123456"),
  });
  expect(response.status).toBe(500);
  expect(diagnostics.alerts.map(({ kind }) => kind)).toEqual(["billing_notification_failed"]);
});

const recordedNotification = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../fixtures/mercado-pago/notification-${name}.json`, import.meta.url),
      "utf8",
    ),
  ) as { type: string; date: string; data: { id: string } };

const notFound = new MercadoPagoRequestError(404);

test("an authorized payment not readable yet is retried without an alert (#339)", async () => {
  const body = recordedNotification("authorized-payment");
  const deliver = (route: ReturnType<typeof createMercadoPagoWebhookRoute>, sent = body) =>
    notify(route, {
      query: `?data.id=${sent.data.id}&type=${sent.type}`,
      body: sent,
      signature: sign(sent.data.id),
    });

  // A second after its charge, as recorded: logged, and sent again.
  const fresh = setup(notFound);
  expect((await deliver(fresh.route)).status).toBe(500);
  expect(fresh.diagnostics.alerts).toEqual([]);
  expect(fresh.diagnostics.logs).toMatchObject([
    { kind: "billing_notification_failed", providerStatus: 404 },
  ]);

  // Still unreadable an hour after its charge: reported.
  const stale = setup(notFound, new Date("2026-12-01T18:51:46Z"));
  expect((await deliver(stale.route)).status).toBe(500);
  expect(stale.diagnostics.alerts).toMatchObject([
    { kind: "billing_notification_failed", providerStatus: 404 },
  ]);

  // Without a date its age is unknown: reported.
  const undated = setup(notFound);
  const withoutDate = { ...body, date: undefined } as unknown as typeof body;
  expect((await deliver(undated.route, withoutDate)).status).toBe(500);
  expect(undated.diagnostics.alerts).toHaveLength(1);
});

test("a 404 on another topic, or another failure of an authorized payment, is reported", async () => {
  for (const [failure, name] of [
    [notFound, "payment"],
    [notFound, "preapproval"],
    [new MercadoPagoRequestError(500), "authorized-payment"],
  ] as const) {
    const { route, diagnostics } = setup(failure);
    const body = recordedNotification(name);
    const response = await notify(route, {
      query: `?data.id=${body.data.id}&type=${body.type}`,
      body: { ...body, date: "2026-12-01T17:51:46Z" },
      signature: sign(body.data.id),
    });
    expect(response.status).toBe(500);
    expect(diagnostics.alerts.map(({ kind }) => kind)).toEqual(["billing_notification_failed"]);
  }
});

test("without Mercado Pago configured, notifications are refused", async () => {
  const route = createMercadoPagoWebhookRoute({ billing: null, secret: null });
  const response = await notify(route, { query: "?data.id=1", signature: sign("1") });
  expect(response.status).toBe(503);
});

test("Mercado Pago's recorded notifications reach billing by their type and id", async () => {
  const { route, received } = setup();
  for (const name of ["payment", "authorized-payment", "preapproval"]) {
    const body = recordedNotification(name);
    const response = await notify(route, {
      query: `?data.id=${body.data.id}&type=${body.type}`,
      body,
      signature: sign(body.data.id),
    });
    expect(response.status).toBe(200);
  }
  expect(received).toEqual([
    { type: "payment", id: "192730419598" },
    { type: "subscription_authorized_payment", id: "7034500955" },
    { type: "subscription_preapproval", id: "ede239214b3249d593f5b7f4424d6f29" },
  ]);
});
