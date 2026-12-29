// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createBrowserDiagnostics",
    from: "@absolutejs/diagnostics/browser",
    fields: {
      environment: "string",
      maxBytes: "number",
      maxConsoleEntries: "number",
      maxNetworkEntries: "number",
      project: "string",
      propagateDiagnosticId: "boolean",
      release: "string",
      replayId: "function",
      traceId: "function",
    },
  },
  {
    name: "createSupportModeController",
    from: "@absolutejs/diagnostics/ui",
    fields: {
      context: "function",
      expiresInMs: "number",
      issueFingerprints: "function",
      maxDurationMs: "number",
      submit: "function",
      traceIds: "function",
    },
  },
  {
    name: "createBrowserDiagnostics",
    from: "@absolutejs/diagnostics",
    fields: {
      environment: "string",
      maxBytes: "number",
      maxConsoleEntries: "number",
      maxNetworkEntries: "number",
      project: "string",
      propagateDiagnosticId: "boolean",
      release: "string",
      replayId: "function",
      traceId: "function",
    },
  },
];
function inspectDiagnostics(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (
      [
        "maxBytes",
        "maxConsoleEntries",
        "maxNetworkEntries",
        "expiresInMs",
        "maxDurationMs",
      ].includes(key) &&
      !(Number.isSafeInteger(value) && value > 0)
    )
      errors.add("Use a positive integer for " + key);
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "diagnostics diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectDiagnostics);
  },
};
