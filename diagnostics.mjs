// Static review only. Do not start recording or publish capture data.
const root = "@absolutejs/diagnostics";
const targets = [root, root + "/browser"].map((from) => ({
  from,
  name: "createBrowserDiagnostics",
  methods: ["start"],
}));
targets.push(
  {
    from: root + "/ui",
    name: "createSupportModeController",
    methods: ["start", "mark", "subscribe", "send"],
  },
  {
    from: root + "/worker",
    name: "createWorkerDiagnosticReporter",
    methods: ["emit", "emitTerminal"],
  },
  { from: root + "/worker", name: "createWorkerDiagnosticReceiver" },
  {
    from: root + "/run",
    name: "createDiagnosticResourceBudget",
    methods: ["observe"],
  },
  {
    from: root + "/run",
    name: "createDiagnosticRunLifecycle",
    methods: ["finish", "exited"],
  },
);
function inspectDiagnostics(r, { absent, unknown }) {
  const { get, call, errors, warnings, pending, prod } = r;
  const { name, method } = call;
  const input = get("$self");
  function choice(value, allowed, key) {
    if (value === unknown) pending.add(key);
    else if (!allowed.includes(value)) errors.add("Check " + key);
  }
  function flag(key) {
    if (get(key) !== absent) choice(get(key), [true, false], key);
  }
  function identifier(key) {
    r.text(key);
    if (
      typeof get(key) === "string" &&
      !/^[a-zA-Z0-9_.:-]{1,96}$/.test(get(key))
    )
      errors.add("Use a short diagnostic identifier for " + key);
  }
  if (method) {
    if (method === "start" && name === "createBrowserDiagnostics") {
      if (input !== absent && r.object("$self")) r.optionalText("reason");
    } else if (method === "start" || method === "mark") r.text("$self");
    else if (method === "subscribe") r.callback("$self");
    else if (method === "send") {
      const submit = call.receiverCallback("submit");
      if (submit === absent || submit === false)
        errors.add("Configure submit before sending a support bundle");
      else if (submit === unknown) pending.add("submit");
    } else if (method === "observe") {
      if (input !== absent && r.object("$self")) r.limit("residentBytes", 0);
    } else if (method === "finish") {
      choice(input, ["completed", "failed"], "outcome");
      choice(
        call.argumentLiteral(1, "sourceUnchanged"),
        [true, false],
        "sourceUnchanged",
      );
    } else if (method === "exited") {
      r.required("$self");
      r.limit("$self", 0);
      r.range("$self", 255, 0);
      const signal = call.argumentLiteral(1);
      if (signal === unknown) pending.add("signal");
      else if (
        signal !== absent &&
        (typeof signal !== "string" || !/^SIG[A-Z0-9]{1,24}$/.test(signal))
      )
        errors.add("Provide a process signal name");
    } else {
      identifier("$self");
      const fields = call.argumentLiteral(1);
      if (
        fields !== unknown ||
        call.argumentArrayLength(1) !== undefined ||
        call.argumentCallback(1) === true
      )
        errors.add("Supply a record of worker fields");
      else if (!call.argumentMembers(1, "$self", "registry"))
        pending.add("worker fields");
    }
    return;
  }
  if (name === "createDiagnosticRunLifecycle") {
    r.callback("$self", true);
    return;
  }
  if (input === unknown && !r.structured("$self")) {
    pending.add("options");
    return;
  }
  if (name === "createBrowserDiagnostics") {
    r.text("project");
    r.optionalText("environment");
    r.optionalText("release");
    r.callback("traceId", true);
    r.callback("replayId", true);
    r.limit("maxConsoleEntries", 0);
    r.limit("maxNetworkEntries", 0);
    r.limit("maxBytes");
    flag("propagateDiagnosticId");
    for (const key of ["preserveQueryValues", "ignoredUrlSubstrings"]) {
      if (get(key) === absent) continue;
      const list = call.members(key, "list");
      if (!list) {
        if (get(key) === unknown && !call.objectLiteral(key)) pending.add(key);
        else errors.add("Use an array of strings for " + key);
        continue;
      }
      for (const item of list) {
        const value = item.literal("$self");
        if (value === unknown) pending.add(key);
        else if (typeof value !== "string" || !value.trim())
          errors.add("Use nonblank entries in " + key);
      }
      if (prod && key === "preserveQueryValues" && list.length)
        warnings.add("Check preserved query values for sensitive data");
    }
    if (get("bodyCapture") !== absent && r.object("bodyCapture")) {
      r.callback("bodyCapture.allow");
      r.limit("bodyCapture.maxBodyBytes");
      flag("bodyCapture.request");
      flag("bodyCapture.response");
      if (
        prod &&
        (get("bodyCapture.request") === true ||
          get("bodyCapture.response") === true)
      )
        warnings.add(
          "Review consent, body allowlist and retention before recording",
        );
    }
  } else if (name === "createSupportModeController") {
    const f = call.factory("diagnostics");
    if (!(
      [root, root + "/browser"].includes(f?.from) &&
      f.name === "createBrowserDiagnostics"
    ))
      r.methods("diagnostics", "start");
    for (const key of ["context", "issueFingerprints", "submit", "traceIds"])
      r.callback(key, true);
    r.limit("expiresInMs");
    r.limit("maxDurationMs", 0);
    r.range("maxDurationMs", 2147483647, 0);
    if (prod && get("maxDurationMs") === 0)
      warnings.add("A zero duration disables automatic stopping");
  } else if (name === "createDiagnosticResourceBudget") {
    const elapsed = get("maxElapsedMs");
    if (elapsed === unknown) pending.add("maxElapsedMs");
    else if (!Number.isFinite(elapsed) || elapsed <= 0)
      errors.add("Set a positive maxElapsedMs");
    r.limit("maxResidentBytes");
    r.callback("now", true);
  } else {
    identifier("jobId");
    const reporter = name === "createWorkerDiagnosticReporter";
    r.callback(reporter ? "send" : "onRecord");
    for (const [key, cap] of [
      ["maxMessages", 256],
      ["maxMessageBytes", 65536],
      ["maxTotalBytes", 1048576],
    ]) {
      r.limit(key);
      r.range(key, cap);
    }
    if (reporter) {
      r.limit("terminalReserveBytes", 0);
      const reserve = get("terminalReserveBytes");
      for (const [key, fallback] of [
        ["maxMessageBytes", 16384],
        ["maxTotalBytes", 262144],
      ]) {
        const max = get(key) === absent ? fallback : get(key);
        if (
          typeof reserve === "number" &&
          typeof max === "number" &&
          reserve > max
        )
          errors.add("Keep terminalReserveBytes within " + key);
      }
    }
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
