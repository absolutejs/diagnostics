import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createBrowserDiagnostics } from "../src/browser";

describe("browser diagnostics", () => {
  beforeAll(() => GlobalRegistrator.register());
  afterAll(() => GlobalRegistrator.unregister());

  test("is explicitly started, bounded, and redacts before retaining bodies", async () => {
    window.location.href = "https://app.example.test/";
    const originalFetch = window.fetch;
    const observed: { propagatedDiagnosticId: string | null } = {
      propagatedDiagnosticId: null,
    };
    window.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      observed.propagatedDiagnosticId = new Headers(init?.headers).get(
        "x-absolutejs-diagnostic-id",
      );
      return new Response(
        JSON.stringify({ paymentToken: "response-wallet-secret", ok: true }),
        {
          headers: {
            "content-type": "application/json",
            "server-timing": "db;dur=12.5",
            traceparent:
              "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
          },
          status: 200,
        },
      );
    }) as unknown as typeof window.fetch;
    const underlyingFetch = window.fetch;
    const diagnostics = createBrowserDiagnostics({
      bodyCapture: {
        allow: ({ sameOrigin }) => sameOrigin,
        request: true,
        response: true,
      },
      maxConsoleEntries: 2,
      maxNetworkEntries: 2,
      project: "test",
      propagateDiagnosticId: true,
    });
    expect(diagnostics.active()).toBeUndefined();

    const session = diagnostics.start({ reason: "test reproduction" });
    await window.fetch(`${location.origin}/checkout?token=url-secret`, {
      body: JSON.stringify({ password: "request-secret", safe: true }),
      headers: {
        authorization: "Bearer header-secret",
        "content-type": "application/json",
      },
      method: "POST",
    });
    const archive = await session.stop();

    expect(window.fetch).toBe(underlyingFetch);
    expect(archive.manifest.completeness).toBe("in-page-partial");
    expect(archive.manifest.reason).toBe("test reproduction");
    expect(observed.propagatedDiagnosticId).toBe(session.id);
    expect(archive.network.some((entry) => entry.initiator === "fetch")).toBe(
      true,
    );
    const serialized = JSON.stringify(archive);
    expect(serialized).not.toContain("url-secret");
    expect(serialized).not.toContain("request-secret");
    expect(serialized).not.toContain("response-wallet-secret");
    expect(serialized).not.toContain("header-secret");
    const fetchEntry = archive.network.find(
      (entry) => entry.initiator === "fetch",
    );
    expect(fetchEntry?.response?.serverTiming).toEqual([
      { duration: 12.5, name: "db" },
    ]);
    expect(fetchEntry?.response?.trace?.traceId).toBe(
      "0af7651916cd43dd8448eb211c80319c",
    );
    expect(session.serializeHar()).toContain('"version":"1.2"');

    window.fetch = originalFetch;
  });
});

test("invalid entry limits are rejected before capture and zero disables retention", async () => {
  for (const key of ["maxConsoleEntries", "maxNetworkEntries"]) {
    for (const invalid of [-1, NaN, Infinity, 1.5]) {
      expect(() =>
        createBrowserDiagnostics({ project: "test", [key]: invalid }),
      ).toThrow(key);
    }
  }
  const session = createBrowserDiagnostics({
    project: "test",
    maxConsoleEntries: 0,
    maxNetworkEntries: 0,
  }).start();
  expect((await session.stop()).network).toHaveLength(0);
});

test("immediate restart after stop does not reuse or clear the wrong browser session", async () => {
  const diagnostics = createBrowserDiagnostics({ project: "restart" });
  const first = diagnostics.start();
  const stopping = first.stop();
  const next = diagnostics.start();
  await stopping;
  expect(next.id).not.toBe(first.id);
  expect(diagnostics.active()).toBe(next);
  await next.stop();
});
