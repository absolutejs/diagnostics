/**
 * `@absolutejs/diagnostics/health` — the health checks of Support Mode, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it. All of them are for the team.
 *
 *   const checker = createHealthChecker({
 *     checks: createDiagnosticsHealthChecks({ purgeEveryMs: 60 * 60_000 }),
 *   });
 *
 * Nothing to wire: `createDiagnosticBlobCaptureStore` records its storage
 * calls, captures it can't read back and each purge, and the Elysia plugin
 * records captures the privacy audit refused. Messages name operations and
 * outcome kinds only: never a capture id, URL, header or body.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  diagnosticsCounts,
  diagnosticsHealthEvents,
  lastDiagnosticsPurge,
  watchDiagnosticsCalls,
  type DiagnosticsFailureKind,
  type DiagnosticsHealthEvent,
  type DiagnosticsHealthSeries,
} from "./healthLog";

export {
  clearDiagnosticsHealthLog,
  recordDiagnosticsFailure,
  recordDiagnosticsProblem,
  recordDiagnosticsSuccess,
  DIAGNOSTICS_FAILURE,
  diagnosticsFailure,
  clearDiagnosticsPurges,
  diagnosticsFailureKind,
  recordDiagnosticsPurge,
  watchDiagnosticsCalls,
  type DiagnosticsFailureKind,
  type DiagnosticsHealthEvent,
  type DiagnosticsHealthSeries,
} from "./healthLog";

export type DiagnosticsHealthCheckName =
  "diagnostics_store" | "diagnostics_retention" | "diagnostics_intake";

export type DiagnosticsHealthOptions = {
  /** How often this app runs `purgeExpired`. Adds `diagnostics_retention`,
   *  which warns when no purge has finished in twice this long: captures
   *  are then kept past their expiry. */
  purgeEveryMs?: number;
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly DiagnosticsHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<DiagnosticsHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/diagnostics";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly DiagnosticsHealthEvent["kind"][] = [
  "configuration",
  "credentials",
  "schema",
];
const REASONS: Partial<Record<DiagnosticsFailureKind, string>> = {
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  protocol: ": it answers in a way the app doesn't expect",
  readonly: ": it only accepts reads",
  schema: ": its tables are missing or out of date",
  rejected: ": it refuses the request",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly DiagnosticsHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (
  events: readonly DiagnosticsHealthEvent[],
  words: Partial<Record<DiagnosticsFailureKind, string>> = REASONS,
) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (words[first.kind] ?? REASONS[first.kind] ?? "")
    : "";
};

/* A capture that won't parse back is corruption, not a protocol mismatch. */
const STORE_REASONS: Partial<Record<DiagnosticsFailureKind, string>> = {
  protocol: ": stored captures can't be read back (corrupt or overwritten)",
};

const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;

export const createDiagnosticsHealthChecks = (
  options: DiagnosticsHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: DiagnosticsHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: DiagnosticsHealthSeries,
    words: { failed: string; working: string },
    settings: {
      keys?: (key: string) => boolean;
      quiet?: DiagnosticsFailureKind;
      reasons?: Partial<Record<DiagnosticsFailureKind, string>>;
      share?: number;
    } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = diagnosticsHealthEvents(series).filter(
      (event) => event.at >= since && (settings.keys?.(event.key) ?? true),
    );
    const byPart = new Map<string, DiagnosticsHealthEvent[]>();
    for (const event of events)
      byPart.set(event.key, [...(byPart.get(event.key) ?? []), event]);
    const parts = [...byPart].map(([key, own]) => {
      const counts = diagnosticsCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1), settings.reasons)}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row, settings.reasons)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures, settings.reasons)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "diagnostics_store",
    {
      impact: "partial_outage",
      summary:
        "The capture store fails, so support captures can't be saved or downloaded, or stored captures can't be read back (they read as gone).",
      title: "Support capture store",
    },
    () =>
      judge(
        "store",
        {
          failed: "The support capture store failed",
          working: "Support captures store",
        },
        { reasons: STORE_REASONS },
      ),
  );

  const { purgeEveryMs } = options;
  if (purgeEveryMs !== undefined)
    add(
      "diagnostics_retention",
      {
        summary:
          "Expired support captures aren't being purged, so diagnostics (redacted, but still a person's session) are kept past their retention.",
        title: "Support capture retention",
      },
      () => {
        const failing = judge("purge", {
          failed: "Purging expired support captures failed",
          working: "Expired support captures are purged",
        });
        if (failing.status !== "pass") return failing;
        const { at, startedAt } = lastDiagnosticsPurge();
        const since = now() - (at ?? startedAt);
        if (since <= 2 * purgeEveryMs) return failing;
        return {
          ...failing,
          message:
            at === undefined
              ? `No purge of expired support captures has run in ${minutes(since)}`
              : `The last purge of expired support captures finished ${minutes(since)} ago`,
          status: "warn" as const,
        };
      },
    );

  add(
    "diagnostics_intake",
    {
      summary:
        "Support captures are refused because the privacy audit still finds something unsafe after redaction. The person gets an error instead of sending their report, so this warns; a run of them usually means redaction is missing a pattern.",
      title: "Support capture intake",
    },
    () => {
      const result = judge(
        "intake",
        {
          failed: "Support captures failed the privacy audit",
          working: "Support captures pass the privacy audit",
        },
        {
          quiet: "rejected",
          reasons: { rejected: ": something unsafe survived redaction" },
        },
      );
      return result.status === "fail"
        ? { ...result, status: "warn" as const }
        : result;
    },
  );

  return checks;
};

/** Record any `DiagnosticCaptureStore`'s calls for `diagnostics_store`.
 *  `createDiagnosticBlobCaptureStore` already does. */
export const watchDiagnosticCaptureStore = <Store extends object>(
  store: Store,
): Store => watchDiagnosticsCalls("store", store);
