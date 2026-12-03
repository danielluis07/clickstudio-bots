import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  createMercadoPagoGateway,
  MercadoPagoRequestError,
  verifyMercadoPagoSignature,
} from "@/platform/mercado-pago";

type Request = { url: string; method: string; headers: unknown; body: unknown };

const preapproval = {
  id: "2c938084726fca480172750000000000",
  status: "authorized",
  payer_email: "dona@sorriso.example",
  external_reference: "tenant",
  auto_recurring: { frequency: 1, frequency_type: "months", transaction_amount: 99.9 },
  next_payment_date: "2027-01-01T12:00:00.000-03:00",
  last_modified: "2026-12-01T09:00:00.000-03:00",
  date_created: "2026-11-30T09:00:00.000-03:00",
};

const gatewayAnswering = (respond: (request: Request) => Response) => {
  const requests: Request[] = [];
  const gateway = createMercadoPagoGateway({
    accessToken: "TEST-123-secret",
    async fetch(url, init) {
      const request = {
        url: String(url),
        method: init?.method ?? "GET",
        headers: init?.headers,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      requests.push(request);
      return respond(request);
    },
  });
  return { gateway, requests };
};

const subscription = {
  cardToken: "card-token",
  payerEmail: "dona@sorriso.example",
  amountCents: 9990,
  startDate: new Date("2027-01-01T15:00:00Z"),
  reason: "ClickStudio Bots: plano mensal",
  externalReference: "tenant",
  idempotencyKey: "attempt-1",
  backUrl: "https://bots.example.com/painel/assinatura",
};

describe("Mercado Pago gateway", () => {
  test("creates a monthly preapproval in BRL with the card token", async () => {
    const { gateway, requests } = gatewayAnswering(() => Response.json(preapproval));

    expect(await gateway.createSubscription(subscription)).toEqual({
      ok: true,
      subscription: {
        id: "2c938084726fca480172750000000000",
        status: "authorized",
        payerEmail: "dona@sorriso.example",
        amountCents: 9990,
        nextChargeAt: new Date("2027-01-01T15:00:00Z"),
        lastCharge: null,
        modifiedAt: new Date("2026-12-01T12:00:00Z"),
        createdAt: new Date("2026-11-30T12:00:00Z"),
        cardBrand: null,
        externalReference: "tenant",
      },
    });
    expect(requests).toEqual([
      {
        url: "https://api.mercadopago.com/preapproval",
        method: "POST",
        headers: {
          Authorization: "Bearer TEST-123-secret",
          "Content-Type": "application/json",
          "X-Idempotency-Key": "attempt-1",
        },
        body: {
          reason: "ClickStudio Bots: plano mensal",
          external_reference: "tenant",
          payer_email: "dona@sorriso.example",
          card_token_id: "card-token",
          auto_recurring: {
            frequency: 1,
            frequency_type: "months",
            transaction_amount: 99.9,
            currency_id: "BRL",
            start_date: "2027-01-01T15:00:00.000Z",
          },
          back_url: "https://bots.example.com/painel/assinatura",
          status: "authorized",
        },
      },
    ]);
  });

  test("leaves the start date out to charge now", async () => {
    const { gateway, requests } = gatewayAnswering(() => Response.json(preapproval));

    await gateway.createSubscription({ ...subscription, startDate: null });
    expect(requests[0].body).toMatchObject({
      auto_recurring: { transaction_amount: 99.9, currency_id: "BRL" },
    });
    expect((requests[0].body as { auto_recurring: object }).auto_recurring).not.toHaveProperty(
      "start_date",
    );
  });

  test("a refused card is rejected; an unavailable provider throws without its body", async () => {
    const refused = gatewayAnswering(() =>
      Response.json({ message: "Card token invalid", status: 400 }, { status: 400 }),
    );
    expect(await refused.gateway.createSubscription(subscription)).toMatchObject({
      ok: false,
      error: "rejected",
    });

    const down = gatewayAnswering(() => new Response("private vendor error", { status: 503 }));
    const failure = await down.gateway.createSubscription(subscription).catch((error) => error);
    expect(failure).toBeInstanceOf(MercadoPagoRequestError);
    expect(failure.httpStatus).toBe(503);
    expect(failure.message).not.toContain("private");
  });

  test("an answer that doesn't say whether it was created throws, rather than refusing the card", async () => {
    for (const status of [408, 409, 429]) {
      const { gateway } = gatewayAnswering(() => new Response(null, { status }));
      const failure = await gateway.createSubscription(subscription).catch((error) => error);
      expect(failure).toBeInstanceOf(MercadoPagoRequestError);
    }
    const unreadable = gatewayAnswering(() => Response.json({ id: preapproval.id }));
    await expect(unreadable.gateway.createSubscription(subscription)).rejects.toThrow();
  });

  test("finds a preapproval, or nothing when Mercado Pago has none", async () => {
    const { gateway } = gatewayAnswering(() =>
      Response.json({ ...preapproval, external_reference: 23546246234 }),
    );
    expect(await gateway.findSubscription(preapproval.id)).toMatchObject({
      externalReference: "23546246234",
    });

    for (const status of [400, 403, 404]) {
      const missing = gatewayAnswering(() => new Response(null, { status }));
      expect(await missing.gateway.findSubscription("none")).toBeNull();
    }
    const down = gatewayAnswering(() => new Response(null, { status: 503 }));
    await expect(down.gateway.findSubscription("any")).rejects.toThrow(MercadoPagoRequestError);
  });

  test("searches every page of a payer's preapprovals for exactly the reference", async () => {
    const all = [
      ...Array.from({ length: 50 }, (_, n) => ({ id: `other-${n}`, external_reference: n })),
      { id: "ours", external_reference: "tenant_1" },
      { id: "prefix", external_reference: "tenant_12" },
      { id: "none", external_reference: null },
    ];
    const { gateway, requests } = gatewayAnswering((request) => {
      const query = new URL(request.url).searchParams;
      const offset = Number(query.get("offset"));
      return Response.json({
        paging: { offset, limit: 50, total: all.length },
        results: all.slice(offset, offset + Number(query.get("limit"))),
      });
    });

    expect(
      await gateway.searchSubscriptions({
        payerEmail: "dona+bot@sorriso.example",
        externalReference: "tenant_1",
      }),
    ).toEqual(["ours"]);
    expect(requests.map(({ url }) => url)).toEqual([
      "https://api.mercadopago.com/preapproval/search?payer_email=dona%2Bbot%40sorriso.example&offset=0&limit=50",
      "https://api.mercadopago.com/preapproval/search?payer_email=dona%2Bbot%40sorriso.example&offset=50&limit=50",
    ]);
  });

  test("searches the whole account when the payer's email finds nothing", async () => {
    const { gateway, requests } = gatewayAnswering((request) =>
      Response.json(
        request.url.includes("payer_email")
          ? { paging: { total: 0 }, results: [] }
          : { paging: { total: 1 }, results: [{ id: "ours", external_reference: "tenant_1" }] },
      ),
    );
    const by = { payerEmail: "dona@sorriso.example", externalReference: "tenant_1" };
    expect(await gateway.searchSubscriptions(by)).toEqual(["ours"]);
    expect(requests.map(({ url }) => url).at(-1)).toBe(
      "https://api.mercadopago.com/preapproval/search?offset=0&limit=50",
    );
  });

  test("lists the payments of every page of a preapproval's charges, oldest first", async () => {
    const all = Array.from({ length: 52 }, (_, n) => ({
      preapproval_id: preapproval.id,
      date_created: new Date(Date.UTC(2030, 0, 1) - n * 1000).toISOString(),
      payment: n === 1 ? null : { id: n },
    }));
    const { gateway } = gatewayAnswering((request) => {
      const query = new URL(request.url).searchParams;
      const offset = Number(query.get("offset"));
      return Response.json({
        paging: { offset, limit: 50, total: all.length },
        results: all.slice(offset, offset + Number(query.get("limit"))),
      });
    });

    const ids = await gateway.fetchPaymentIds(preapproval.id);
    expect(ids).toHaveLength(51);
    expect(ids.slice(0, 2)).toEqual(["51", "50"]);
    expect(ids.slice(-2)).toEqual(["2", "0"]);
  });

  test("a search of several requests stops as soon as it is told to", async () => {
    const { gateway, requests } = gatewayAnswering(() =>
      Response.json({
        paging: { total: 500, limit: 1 },
        results: [
          {
            id: "other",
            preapproval_id: preapproval.id,
            date_created: preapproval.date_created,
          },
        ],
      }),
    );
    const onlyOne = () => {
      requests.length = 0;
      return () => {
        if (requests.length) throw new Error("Out of time");
      };
    };
    const by = { payerEmail: "dona@sorriso.example", externalReference: "tenant_1" };

    await expect(gateway.searchSubscriptions(by, onlyOne())).rejects.toThrow("Out of time");
    expect(requests).toHaveLength(1);
    await expect(gateway.fetchPaymentIds(preapproval.id, onlyOne())).rejects.toThrow("Out of time");
    expect(requests).toHaveLength(1);
    await expect(gateway.fetchLatestAuthorizedPayment(preapproval.id, onlyOne())).rejects.toThrow(
      "Out of time",
    );
    expect(requests).toHaveLength(1);
  });

  test("fetches and cancels a preapproval", async () => {
    const { gateway, requests } = gatewayAnswering((request) =>
      Response.json(
        request.method === "PUT"
          ? { ...preapproval, status: "cancelled", payer_email: "" }
          : {
              ...preapproval,
              summarized: {
                charged_quantity: 1,
                last_charged_date: "2026-12-01T10:05:00.000-03:00",
                last_charged_amount: "99.90",
              },
            },
      ),
    );

    expect(await gateway.fetchSubscription(preapproval.id)).toMatchObject({
      status: "authorized",
      lastCharge: { at: new Date("2026-12-01T13:05:00Z"), amountCents: 9990 },
    });
    expect(await gateway.updateSubscription(preapproval.id, { status: "cancelled" })).toMatchObject(
      { status: "cancelled", payerEmail: null },
    );
    expect(requests.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      {
        url: `https://api.mercadopago.com/preapproval/${preapproval.id}`,
        method: "GET",
        body: undefined,
      },
      {
        url: `https://api.mercadopago.com/preapproval/${preapproval.id}`,
        method: "PUT",
        body: { status: "cancelled" },
      },
    ]);
  });

  test("changes a preapproval's card, resuming it when asked, and reads the brand", async () => {
    const { gateway, requests } = gatewayAnswering(() =>
      Response.json({ ...preapproval, card_id: 123123123, payment_method_id: "master" }),
    );

    expect(
      await gateway.changeCard(preapproval.id, { cardToken: "new-card-token", resume: false }),
    ).toMatchObject({
      ok: true,
      subscription: { id: preapproval.id, amountCents: 9990, cardBrand: "master" },
    });
    await gateway.changeCard(preapproval.id, { cardToken: "new-card-token", resume: true });
    expect(requests.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      {
        url: `https://api.mercadopago.com/preapproval/${preapproval.id}`,
        method: "PUT",
        body: { card_token_id: "new-card-token" },
      },
      {
        url: `https://api.mercadopago.com/preapproval/${preapproval.id}`,
        method: "PUT",
        body: { card_token_id: "new-card-token", status: "authorized" },
      },
    ]);
  });

  test("a refused new card is rejected; an unavailable provider throws", async () => {
    const refused = gatewayAnswering(() => Response.json({ status: 400 }, { status: 400 }));
    expect(
      await refused.gateway.changeCard(preapproval.id, { cardToken: "bad", resume: false }),
    ).toMatchObject({ ok: false, error: "rejected" });

    const down = gatewayAnswering(() => new Response("down", { status: 502 }));
    const failure = await down.gateway
      .changeCard(preapproval.id, { cardToken: "new-card-token", resume: false })
      .catch((error) => error);
    expect(failure).toBeInstanceOf(MercadoPagoRequestError);
  });

  test("reads a payment, and the Subscription it charged", async () => {
    const payment = {
      id: 1234567890,
      status: "approved",
      status_detail: "accredited",
      transaction_amount: 99.9,
      date_created: "2026-12-01T09:59:58.000-03:00",
      date_approved: "2026-12-01T10:00:00.000-03:00",
      date_last_updated: "2026-12-03T08:00:00.000-03:00",
      external_reference: "tenant",
      point_of_interaction: { transaction_data: { subscription_id: preapproval.id } },
    };
    const { gateway, requests } = gatewayAnswering((request) =>
      Response.json(
        request.url.endsWith("/2") ? { ...payment, id: 2, point_of_interaction: {} } : payment,
      ),
    );

    expect(await gateway.fetchPayment("1234567890")).toEqual({
      id: "1234567890",
      status: "approved",
      statusDetail: "accredited",
      amountCents: 9990,
      createdAt: new Date("2026-12-01T12:59:58Z"),
      approvedAt: new Date("2026-12-01T13:00:00Z"),
      subscriptionId: preapproval.id,
      externalReference: "tenant",
      modifiedAt: new Date("2026-12-03T11:00:00Z"),
    });
    expect((await gateway.fetchPayment("2")).subscriptionId).toBeNull();
    expect(requests[0].url).toBe("https://api.mercadopago.com/v1/payments/1234567890");
  });

  test("reads the payments a chargeback disputes", async () => {
    const { gateway, requests } = gatewayAnswering(() =>
      Response.json({ id: "217000087654321000", payments: [1234567890], amount: 99.9 }),
    );

    expect(await gateway.fetchChargebackPaymentIds("217000087654321000")).toEqual(["1234567890"]);
    expect(requests[0].url).toBe("https://api.mercadopago.com/v1/chargebacks/217000087654321000");
  });

  test("reads an authorized payment's Subscription and payment", async () => {
    const { gateway, requests } = gatewayAnswering(() =>
      Response.json({
        id: 6114264375,
        type: "scheduled",
        preapproval_id: preapproval.id,
        status: "processed",
        payment: { id: 1234567890, status: "approved", status_detail: "accredited" },
      }),
    );

    expect(await gateway.fetchAuthorizedPayment("6114264375")).toEqual({
      subscriptionId: preapproval.id,
      paymentId: "1234567890",
    });
    expect(requests[0].url).toBe("https://api.mercadopago.com/authorized_payments/6114264375");
  });

  // 25 monthly charges, paged 12 at a time as the sandbox answered. Charge n
  // was created in month n and settled by payment 100 + n.
  const searchAnswering = (order: "newest first" | "oldest first") => {
    const charges = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      type: "scheduled",
      preapproval_id: preapproval.id,
      date_created: new Date(Date.UTC(2025, index, 1, 15)).toISOString(),
      payment: { id: 101 + index, status: "rejected" },
    }));
    const listed = order === "newest first" ? charges.toReversed() : charges;
    return gatewayAnswering((request) => {
      const url = new URL(request.url);
      if (url.searchParams.get("preapproval_id") === "none")
        return Response.json({ paging: { offset: 0, limit: 12, total: 0 }, results: [] });
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 12);
      return Response.json({
        paging: { offset, limit, total: listed.length },
        results: listed.slice(offset, offset + limit),
      });
    });
  };

  for (const order of ["newest first", "oldest first"] as const)
    test(`finds a Subscription's most recent authorized payment, past the first page, ${order}`, async () => {
      const { gateway, requests } = searchAnswering(order);

      expect(await gateway.fetchLatestAuthorizedPayment(preapproval.id)).toEqual({
        subscriptionId: preapproval.id,
        paymentId: "125",
      });
      expect(requests.map(({ url }) => url)).toEqual([
        `https://api.mercadopago.com/authorized_payments/search?preapproval_id=${preapproval.id}`,
        `https://api.mercadopago.com/authorized_payments/search?preapproval_id=${preapproval.id}&offset=13&limit=12`,
      ]);
      expect(await gateway.fetchLatestAuthorizedPayment("none")).toBeNull();
    });

  test("refuses an id that could leave its path", async () => {
    const { gateway, requests } = gatewayAnswering(() => Response.json(preapproval));
    await expect(gateway.fetchPayment("../preapproval")).rejects.toThrow();
    expect(requests).toEqual([]);
  });
});

// Hashes computed with `openssl dgst -sha256 -hmac test-secret` over the
// manifest Mercado Pago documents: `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`.
const secret = "test-secret";
const requestId = "bb56a2f1-6aae-46ac-982e-9dcd3581d08e";
const signed = "ts=1704908010,v1=aa03614f237c28380f08b45b5ad11eea289b7546c54c5c6a042611e605f16b3d";

// Mercado Pago's answers in the sandbox (#301), with the account's, payer's,
// card's and Tenant's identifiers replaced.
const recorded = (name: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../fixtures/mercado-pago/${name}.json`, import.meta.url), "utf8"),
  );
const recordedSubscription = "ede239214b3249d593f5b7f4424d6f29";
const recordedReference = "019a0871-5e00-7000-8000-000000000001_0123456789abcdef01234567";

describe("Mercado Pago's recorded answers", () => {
  const answering = (name: string, status = 200) =>
    gatewayAnswering(() => Response.json(recorded(name), { status })).gateway;

  test("a new preapproval, charged at once: an empty payer email and the first charge", async () => {
    expect(await answering("preapproval-created").fetchSubscription(recordedSubscription)).toEqual({
      id: recordedSubscription,
      status: "authorized",
      payerEmail: null,
      amountCents: 9990,
      nextChargeAt: new Date("2026-12-02T17:51:47Z"),
      lastCharge: { at: new Date("2026-12-01T17:51:47Z"), amountCents: 9990 },
      modifiedAt: new Date("2026-12-01T17:51:47.970Z"),
      createdAt: new Date("2026-12-01T17:51:46Z"),
      cardBrand: "master",
      externalReference: recordedReference,
    });
  });

  test("the first charge's payment names no preapproval, only the reference", async () => {
    expect(await answering("payment-first-charge").fetchPayment("192730419598")).toMatchObject({
      status: "approved",
      amountCents: 9990,
      subscriptionId: null,
      externalReference: recordedReference,
    });
  });

  test("a renewal's payment names its preapproval in its metadata", async () => {
    expect(await answering("payment-renewal").fetchPayment("192934551946")).toMatchObject({
      status: "approved",
      amountCents: 9990,
      subscriptionId: recordedSubscription,
      externalReference: recordedReference,
    });
  });

  test("an authorized payment names its preapproval and payment, once readable", async () => {
    expect(
      await answering("authorized-payment-renewal").fetchAuthorizedPayment("7034551907"),
    ).toEqual({ subscriptionId: recordedSubscription, paymentId: "192934551946" });

    // Read within seconds of the charge, it doesn't exist yet (#339).
    const failure = await answering("authorized-payment-not-ready", 404)
      .fetchAuthorizedPayment("7034500955")
      .catch((error) => error);
    expect(failure).toBeInstanceOf(MercadoPagoRequestError);
    expect(failure.httpStatus).toBe(404);
  });

  test("a card refused when changing it is a refusal; a cancel reads cancelled", async () => {
    expect(
      await answering("card-change-refused", 402).changeCard(recordedSubscription, {
        cardToken: "card-token",
        resume: false,
      }),
    ).toMatchObject({ ok: false, error: "rejected" });
    expect(
      await answering("preapproval-cancelled").updateSubscription(recordedSubscription, {
        status: "cancelled",
      }),
    ).toMatchObject({ status: "cancelled", nextChargeAt: new Date("2026-12-03T17:51:47Z") });
  });
});

describe("Mercado Pago webhook signature", () => {
  test("accepts the HMAC of the id, request id and timestamp", () => {
    expect(
      verifyMercadoPagoSignature({ signature: signed, requestId, dataId: "123456", secret }),
    ).toBe(true);
  });

  test("rejects another id, request id, secret or a malformed header", () => {
    const valid = { signature: signed, requestId, dataId: "123456", secret };
    expect(verifyMercadoPagoSignature({ ...valid, dataId: "123457" })).toBe(false);
    expect(verifyMercadoPagoSignature({ ...valid, requestId: "other" })).toBe(false);
    expect(verifyMercadoPagoSignature({ ...valid, secret: "other-secret" })).toBe(false);
    expect(verifyMercadoPagoSignature({ ...valid, signature: null })).toBe(false);
    expect(verifyMercadoPagoSignature({ ...valid, signature: "v1=aa03" })).toBe(false);
    expect(verifyMercadoPagoSignature({ ...valid, signature: "ts=1704908010" })).toBe(false);
    expect(
      verifyMercadoPagoSignature({ ...valid, signature: "ts=1704908011,v1=" + "0".repeat(64) }),
    ).toBe(false);
  });

  test("leaves a missing value's pair out of the manifest", () => {
    expect(
      verifyMercadoPagoSignature({
        signature:
          "ts=1704908010,v1=0352f16f83533519db8a5a675ee8eadebe882de153ed83c5fdb3083b8fb47d6e",
        requestId: null,
        dataId: "2c938084726fca480172750000000000",
        secret,
      }),
    ).toBe(true);
    expect(
      verifyMercadoPagoSignature({
        signature:
          "ts=1704908010,v1=664c032a99e6fa4a3dfc1e87d330b9020a480414772a2389b5601835d9179cd8",
        requestId,
        dataId: null,
        secret,
      }),
    ).toBe(true);
  });

  test("accepts an alphanumeric id signed in lowercase", () => {
    expect(
      verifyMercadoPagoSignature({
        signature:
          "ts=1704908010,v1=0352f16f83533519db8a5a675ee8eadebe882de153ed83c5fdb3083b8fb47d6e",
        requestId: null,
        dataId: "2C938084726FCA480172750000000000",
        secret,
      }),
    ).toBe(true);
  });
});
