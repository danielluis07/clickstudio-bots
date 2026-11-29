import { describe, expect, test } from "bun:test";
import { createRequestErrorReporter } from "@/server/request-errors";
import { createTestDiagnostics } from "@/test/support/diagnostics";

const phone = "5511988887777";
const secrets = [phone, "Maria Souza", "maria@example.com", "convite-secreto", "token-secreto"];

type RequestContext = Parameters<ReturnType<typeof createRequestErrorReporter>>[2];

const requestOf = () => ({
  path: "/convite/convite-secreto?email=maria@example.com",
  method: "POST",
  headers: { cookie: "session=token-secreto" },
});

const contextOf = (routeType: RequestContext["routeType"]): RequestContext => ({
  routerKind: "App Router",
  routePath: "/convite/[invitationId]",
  routeType,
  revalidateReason: undefined,
});

const failure = (digest?: string) =>
  Object.assign(
    new TypeError(`Maria Souza ${phone} maria@example.com`),
    digest === undefined ? {} : { digest },
  );

const setUp = () => {
  const diagnostics = createTestDiagnostics();
  return { diagnostics, report: createRequestErrorReporter(diagnostics) };
};

describe("request errors", () => {
  for (const routeType of ["render", "action", "route", "proxy"] as const)
    test(`an error of route type ${routeType} sends one scrubbed alert with its digest`, async () => {
      const { diagnostics, report } = setUp();
      await report(failure("2883718253"), requestOf(), contextOf(routeType));

      expect(diagnostics.alerts).toHaveLength(1);
      expect(diagnostics.alerts[0]).toMatchObject({
        kind: "request_failed",
        errorClass: "TypeError",
        operation: routeType,
        digest: "2883718253",
      });
      const serialized = JSON.stringify(diagnostics.alerts);
      for (const secret of secrets) expect(serialized).not.toContain(secret);
    });

  test("redirect() and notFound() are answers, not failures", async () => {
    const { diagnostics, report } = setUp();
    for (const digest of ["NEXT_REDIRECT;replace;/entrar;307;", "NEXT_HTTP_ERROR_FALLBACK;404"])
      await report(failure(digest), requestOf(), contextOf("action"));
    expect(diagnostics.alerts).toEqual([]);
    expect(diagnostics.logs).toEqual([]);
  });

  test("a failure Next hands over twice for one request alerts once", async () => {
    const { diagnostics, report } = setUp();
    const request = requestOf();
    // The second is React's copy of the first, with the same digest.
    await report(failure("123"), request, contextOf("render"));
    await report(failure("123"), { ...request }, contextOf("render"));
    expect(diagnostics.alerts).toHaveLength(1);

    const thrown = failure();
    await report(thrown, requestOf(), contextOf("route"));
    await report(thrown, requestOf(), contextOf("route"));
    expect(diagnostics.alerts).toHaveLength(2);
  });

  test("the same failure in another request alerts again", async () => {
    const { diagnostics, report } = setUp();
    await report(failure("123"), requestOf(), contextOf("render"));
    await report(failure("123"), requestOf(), contextOf("render"));
    expect(diagnostics.alerts).toHaveLength(2);
  });

  test("a digest that is not one of Next's hashes is dropped", async () => {
    const { diagnostics, report } = setUp();
    const texts = [phone, "Maria Souza", "/convite/convite-secreto", "1e5", "4294967296", ""];
    for (const digest of texts) await report(failure(digest), requestOf(), contextOf("render"));
    expect(diagnostics.alerts).toHaveLength(texts.length);
    for (const alert of diagnostics.alerts) expect(alert).not.toHaveProperty("digest");
  });

  test("a thrown value that is not an Error alerts without its content", async () => {
    const { diagnostics, report } = setUp();
    for (const thrown of [`Maria Souza ${phone}`, null])
      await report(thrown, requestOf(), contextOf("action"));
    expect(diagnostics.alerts).toEqual([
      { kind: "request_failed", errorClass: "Error", operation: "action" },
      { kind: "request_failed", errorClass: "Error", operation: "action" },
    ]);
  });
});
