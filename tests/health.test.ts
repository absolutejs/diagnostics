import { beforeEach, describe, expect, test } from "bun:test";
import {
  createDiagnosticBlobCaptureStore,
  type DiagnosticBlobStore,
} from "../src/blob";
import { diagnosticsPlugin } from "../src/elysia";
import {
  clearDiagnosticsHealthLog,
  clearDiagnosticsPurges,
  createDiagnosticsHealthChecks,
  recordDiagnosticsProblem,
  type DiagnosticsHealthCheckName,
} from "../src/health";
import { createSupportBundle } from "../src/support";
import { archiveFixture } from "./fixtures";

const memoryBlob = () => {
  const values = new Map<string, Uint8Array>();
  const blob: DiagnosticBlobStore = {
    delete: async (key) => {
      values.delete(key);
    },
    get: async (key) => values.get(key) ?? null,
    list: async ({ prefix = "" } = {}) => ({
      objects: [...values.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ key })),
      truncated: false,
    }),
    put: async (key, body) => {
      values.set(
        key,
        typeof body === "string" ? new TextEncoder().encode(body) : body,
      );
      return {};
    },
  };
  return { blob, values };
};

let clock = 0;
const run = async (name: DiagnosticsHealthCheckName, purgeEveryMs?: number) => {
  const check = createDiagnosticsHealthChecks({
    graceMs: 0,
    now: () => clock,
    ...(purgeEveryMs === undefined ? {} : { purgeEveryMs }),
  }).find((candidate) => candidate.name === name);
  if (!check) throw new Error(`no ${name}`);
  return check.check();
};

beforeEach(() => {
  clock = Date.now();
  clearDiagnosticsHealthLog();
  clearDiagnosticsPurges(clock);
});

describe("diagnostics_store and retention", () => {
  test("an unreadable capture is reported, and purged instead of kept forever", async () => {
    const { blob, values } = memoryBlob();
    const events: string[] = [];
    const store = createDiagnosticBlobCaptureStore({
      blob,
      onLifecycleEvent: (event) => {
        events.push(event.kind);
      },
    });
    await store.put({ expiresAt: 1, har: "{}", id: "old", receivedAt: 0 });
    await store.put({ har: "{}", id: "fresh", receivedAt: 0 });
    values.set(
      "diagnostics/broken.json",
      new TextEncoder().encode("{not json"),
    );
    expect(await store.get?.("broken")).toBeNull();
    expect(await run("diagnostics_store")).toMatchObject({
      message:
        "The support capture store failed 1 time in the last 15 min: stored captures can't be read back (corrupt or overwritten)",
      status: "warn",
    });
    expect(await store.purgeExpired(10)).toBe(2);
    expect(events.toSorted()).toEqual([
      "diagnostic.expired",
      "diagnostic.unreadable",
    ]);
    expect([...values.keys()]).toEqual(["diagnostics/fresh.json"]);
  });

  test("retention warns when purges stop", async () => {
    const { blob } = memoryBlob();
    const store = createDiagnosticBlobCaptureStore({ blob });
    const hour = 60 * 60_000;
    clock += 3 * hour;
    expect(await run("diagnostics_retention", hour)).toMatchObject({
      message: "No purge of expired support captures has run in 180 min",
      status: "warn",
    });
    clearDiagnosticsPurges(Date.now());
    await store.purgeExpired();
    clock = Date.now();
    expect((await run("diagnostics_retention", hour)).status).toBe("pass");
    expect(
      createDiagnosticsHealthChecks().some(
        (check) => check.name === "diagnostics_retention",
      ),
    ).toBeFalse();
  });

  test("a failing store counts, and a failing purge fails retention", async () => {
    const { blob } = memoryBlob();
    const down = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const store = createDiagnosticBlobCaptureStore({
      blob: { ...blob, list: async () => Promise.reject(down) },
    });
    for (let index = 0; index < 3; index += 1)
      await store.purgeExpired().catch(() => undefined);
    expect((await run("diagnostics_store")).status).toBe("fail");
    expect(await run("diagnostics_retention", 60 * 60_000)).toMatchObject({
      message:
        "Purging expired support captures failed 3 times in a row: it can't be reached",
      status: "fail",
    });
  });
});

describe("diagnostics_intake", () => {
  const post = (app: ReturnType<typeof diagnosticsPlugin>, body: unknown) =>
    app.handle(
      new Request("http://localhost/api/diagnostics", {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
  const app = () =>
    diagnosticsPlugin({
      authorize: () => true,
      store: { put: () => Promise.resolve() },
    });

  test("accepted captures pass", async () => {
    expect((await post(app(), { archive: archiveFixture() })).status).toBe(201);
    expect(await run("diagnostics_intake")).toMatchObject({
      observed: { successes: 1 },
      status: "pass",
    });
  });

  test("a header written out as marker data is redacted, not refused", () => {
    const bundle = createSupportBundle({
      archive: archiveFixture(),
      markers: [
        {
          at: 1,
          data: { name: "authorization", value: "opaque-secret" },
          label: "x",
        },
      ],
    });
    expect(bundle.markers[0]?.data).toEqual({
      name: "authorization",
      value: "[REDACTED]",
    });
  });

  test("a bad expiry is the client's mistake, not a privacy refusal", async () => {
    const bundle = createSupportBundle({ archive: archiveFixture() });
    const status = (
      await post(app(), {
        bundle: { ...bundle, manifest: { ...bundle.manifest, expiresAt: 1 } },
      })
    ).status;
    expect(status).toBe(422);
    expect((await run("diagnostics_intake")).observed).toMatchObject({
      failures: 0,
    });
  });

  test("refusals by the privacy audit warn after a run, and never fail", async () => {
    recordDiagnosticsProblem("intake", "har", "rejected");
    expect((await run("diagnostics_intake")).status).toBe("pass");
    for (let index = 0; index < 5; index += 1)
      recordDiagnosticsProblem("intake", "har", "rejected");
    expect(await run("diagnostics_intake")).toMatchObject({
      message:
        "Support captures failed the privacy audit 6 times in a row: something unsafe survived redaction",
      status: "warn",
    });
  });
});
