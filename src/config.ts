// Turns a ChaosConfig (from nsh-chaos.toml through the CLI, or written in a test) into the resolved form the
// runner uses: durations in ms, defaults filled in, patterns compiled. Unknown keys are errors, so a typo in
// the TOML does not silently turn a check off.

import { CORE_PRESET_NAMES, PRESET_NAMES, WS_PRESET_NAMES } from "./presets";
import type { ActionSpec, ChaosConfig, EpisodeSpec, Fault, Invariant, Probes, RouteSpec, TelemetryConfig, WsRouteHandler } from "./types";
import { ms, pattern, type Pattern } from "./util";

export interface ResolvedTelemetry {
  endpoint: string;
  pattern: Pattern;
  format: "auto" | "otlp" | "generic";
  expectOnFailure: boolean;
  expectWithin: number;
  maxRate: number | null;
  isolate: boolean;
  verifyTracePropagation: boolean;
  minErrorContextSpans: number | null;
  maxSpanDuration: number | null;
}

export interface ResolvedOracles {
  maxEndpointRate: number | null;
  maxTotalRate: number | null;
  backoff: { minStreak: number; minGap: number; growth: number; cap: number } | null;
  maxInflight: number | null;
  maxLoading: number | null;
  maxBlank: number | null;
  recoverWithin: number | null;
  appErrors: boolean;
  unhandledRejections: boolean;
  maxCommitRate: number | null;
  maxLayoutRate: number | null;
  dependencyIsolation: boolean;
  maxWsConnectRate: number | null;
  wsBackoff: { minStreak: number; minGap: number; growth: number; cap: number } | null;
}

export interface ResolvedConfig {
  entry: string;
  duration: number;
  tick: number;
  recovery: number;
  presets: string[];
  faults: EpisodeSpec[];
  targets: string[];
  optionalTargets: string[];
  optionalPatterns: Pattern[];
  telemetry: ResolvedTelemetry | null;
  routes: { pattern: Pattern; spec: RouteSpec }[];
  wsRoutes: { pattern: Pattern; handler: WsRouteHandler }[];
  latency: [number, number];
  actions: ActionSpec[];
  actionRate: number;
  probes: Probes;
  recoveryPresses: string[];
  oracles: ResolvedOracles;
  invariants: Invariant[];
  open: NonNullable<ChaosConfig["open"]>;
  shrink: { maxRuns: number } | null;
  checkReproducible: boolean;
  traceAll: boolean;
  handleDialogs: boolean;
  screenshot: string | null;
}

const CONFIG_KEYS = [
  "entry", "duration", "tick", "recovery", "presets", "faults", "target", "optionalTargets", "telemetry", "routes", "wsRoutes", "latency", "actions",
  "actionRate", "probes", "recoveryPresses", "oracles", "invariants", "open", "shrink", "checkReproducible",
  "traceAll", "handleDialogs", "screenshot",
];
const TELEMETRY_KEYS = [
  "endpoint", "format", "expectOnFailure", "expectWithin", "maxRate", "isolate",
  "verifyTracePropagation", "minErrorContextSpans", "maxSpanDuration",
];
const ORACLE_KEYS = [
  "maxEndpointRate", "maxTotalRate", "backoff", "maxInflight", "maxLoading", "maxBlank", "recoverWithin",
  "appErrors", "unhandledRejections", "maxCommitRate", "maxLayoutRate", "dependencyIsolation", "maxWsConnectRate", "wsBackoff",
];
const BACKOFF_KEYS = ["minStreak", "minGap", "growth", "cap"];
const FAULT_KINDS = ["status", "error", "latency", "hang", "offline", "corrupt", "stream", "module", "storage", "ws"];
const STORAGE_MODES = ["corrupt-json", "empty", "truncate", "wrong-type", "null-fields"];
const WS_ACTIONS = ["drop", "reject", "delay", "drop-frame", "reorder", "corrupt", "blackhole"];

function checkKeys(obj: object, allowed: string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`nsh-chaos: unknown key "${key}" in ${where} (known: ${allowed.join(", ")})`);
    }
  }
}

function limit(value: number | false | undefined, fallback: number): number | null {
  return value === false ? null : value ?? fallback;
}

function window(value: string | number | false | undefined, fallback: number, what: string): number | null {
  return value === false ? null : ms(value ?? fallback, what);
}

function checkFault(fault: Fault, where: string): void {
  if (!fault || !FAULT_KINDS.includes(fault.kind)) {
    throw new Error(`nsh-chaos: ${where}: fault.kind must be one of ${FAULT_KINDS.join(", ")}`);
  }
  if (fault.kind === "module" && (!fault.module || !fault.export)) {
    throw new Error(`nsh-chaos: ${where}: module fault needs \`module\` and \`export\``);
  }
  if (fault.kind === "ws" && !WS_ACTIONS.includes(fault.action)) {
    throw new Error(`nsh-chaos: ${where}: ws fault.action must be one of ${WS_ACTIONS.join(", ")}`);
  }
  if (fault.kind === "storage" && fault.mode !== undefined && !STORAGE_MODES.includes(fault.mode)) {
    throw new Error(`nsh-chaos: ${where}: storage fault.mode must be one of ${STORAGE_MODES.join(", ")}`);
  }
}

export function resolveConfig(config: ChaosConfig): ResolvedConfig {
  if (!config || typeof config.entry !== "string") throw new Error("nsh-chaos: the configuration needs `entry`, the app's entry");
  checkKeys(config, CONFIG_KEYS, "the configuration");
  const o = config.oracles ?? {};
  checkKeys(o, ORACLE_KEYS, "oracles");
  checkKeys(config.probes ?? {}, ["loading", "error", "ready"], "probes");
  if (o.backoff) checkKeys(o.backoff, BACKOFF_KEYS, "oracles.backoff");
  if (o.wsBackoff) checkKeys(o.wsBackoff, BACKOFF_KEYS, "oracles.wsBackoff");
  if (config.shrink && typeof config.shrink === "object") checkKeys(config.shrink, ["maxRuns"], "shrink");
  (config.faults ?? []).forEach((f, i) => checkKeys(f, ["start", "end", "match", "p", "fault"], `faults[${i}]`));

  const duration = ms(config.duration ?? 60_000, "duration");
  const tick = ms(config.tick ?? 50, "tick");
  const recovery = ms(config.recovery ?? 20_000, "recovery");
  if (tick <= 0) throw new Error("nsh-chaos: tick must be above 0");
  if (recovery >= duration) throw new Error("nsh-chaos: recovery must be shorter than duration");

  const actions = config.actions ?? [];
  const rawOptional = config.optionalTargets === undefined
    ? []
    : Array.isArray(config.optionalTargets)
    ? config.optionalTargets
    : [config.optionalTargets];

  let telemetry: ResolvedTelemetry | null = null;
  if (config.telemetry !== undefined) {
    const tc: TelemetryConfig = typeof config.telemetry === "string"
      ? { endpoint: config.telemetry }
      : config.telemetry;
    if (typeof config.telemetry !== "string") checkKeys(tc, TELEMETRY_KEYS, "telemetry");
    if (!tc.endpoint || typeof tc.endpoint !== "string") {
      throw new Error("nsh-chaos: telemetry.endpoint must be a URL pattern (e.g. \"POST https://otel.example.com/v1/traces\")");
    }
    const format = tc.format ?? "auto";
    if (!["auto", "otlp", "generic"].includes(format)) {
      throw new Error(`nsh-chaos: telemetry.format must be "auto", "otlp", or "generic"`);
    }
    telemetry = {
      endpoint: tc.endpoint,
      pattern: pattern(tc.endpoint, "POST"),
      format,
      expectOnFailure: tc.expectOnFailure ?? true,
      expectWithin: ms(tc.expectWithin ?? 12_000, "telemetry.expectWithin"),
      maxRate: limit(tc.maxRate, 10),
      isolate: tc.isolate ?? true,
      verifyTracePropagation: tc.verifyTracePropagation ?? true,
      minErrorContextSpans: tc.minErrorContextSpans === false || tc.minErrorContextSpans === undefined ? null : tc.minErrorContextSpans,
      maxSpanDuration: tc.maxSpanDuration === false || tc.maxSpanDuration === undefined ? null : ms(tc.maxSpanDuration, "telemetry.maxSpanDuration"),
    };
  }

  const optionalTargets = [...rawOptional];
  if (telemetry && telemetry.isolate && !optionalTargets.includes(telemetry.endpoint)) {
    optionalTargets.push(telemetry.endpoint);
  }

  const hasWsRoutes = Object.keys(config.wsRoutes ?? {}).length > 0;
  const hasStorageKeys = Object.keys(config.open?.storage ?? {}).length > 0;

  let presets: string[];
  if (config.presets === undefined) {
    presets = CORE_PRESET_NAMES.filter((p) => p !== "route-churn" || actions.length > 0);
    if (optionalTargets.length > 0) presets.push("optional-outage");
    if (hasWsRoutes) presets.push(...WS_PRESET_NAMES);
  } else if (config.presets.includes("*")) {
    presets = PRESET_NAMES.filter(
      (p) =>
        (p !== "route-churn" || actions.length > 0) &&
        (p !== "optional-outage" || optionalTargets.length > 0) &&
        (p !== "storage-corrupt" || hasStorageKeys) &&
        (!WS_PRESET_NAMES.includes(p) || hasWsRoutes),
    );
  } else {
    presets = config.presets;
  }
  for (const p of presets) {
    if (!PRESET_NAMES.includes(p)) throw new Error(`nsh-chaos: unknown preset "${p}" (known: ${PRESET_NAMES.join(", ")})`);
  }
  if (presets.includes("route-churn") && actions.length === 0) {
    throw new Error('nsh-chaos: preset "route-churn" needs `actions` to churn through');
  }
  if (presets.includes("optional-outage") && optionalTargets.length === 0) {
    throw new Error('nsh-chaos: preset "optional-outage" needs `optionalTargets` to fault');
  }
  if (presets.includes("storage-corrupt") && !hasStorageKeys) {
    throw new Error('nsh-chaos: preset "storage-corrupt" needs `open.storage` keys to corrupt');
  }
  const faults = config.faults ?? [];
  faults.forEach((f, i) => checkFault(f.fault, `faults[${i}]`));
  for (const a of actions) {
    if ("custom" in a && typeof a.run !== "function") throw new Error(`nsh-chaos: custom action "${a.custom}" needs a run function`);
  }

  const targets = config.target === undefined ? ["*"] : Array.isArray(config.target) ? config.target : [config.target];
  const backoff = o.backoff === false ? null : {
    minStreak: o.backoff?.minStreak ?? 3,
    minGap: ms(o.backoff?.minGap ?? 200, "oracles.backoff.minGap"),
    growth: o.backoff?.growth ?? 1.5,
    cap: ms(o.backoff?.cap ?? 5_000, "oracles.backoff.cap"),
  };

  const wsBackoff = o.wsBackoff === false ? null : {
    minStreak: o.wsBackoff?.minStreak ?? 3,
    minGap: ms(o.wsBackoff?.minGap ?? 200, "oracles.wsBackoff.minGap"),
    growth: o.wsBackoff?.growth ?? 1.5,
    cap: ms(o.wsBackoff?.cap ?? 5_000, "oracles.wsBackoff.cap"),
  };

  const shrink = config.shrink === false ? null : { maxRuns: (typeof config.shrink === "object" ? config.shrink.maxRuns : undefined) ?? 64 };

  const routes = Object.entries(config.routes ?? {}).map(([key, spec]) => ({ pattern: pattern(key, "GET"), spec }));
  if (telemetry && !routes.some((r) => r.pattern.source === telemetry!.endpoint)) {
    routes.push({ pattern: telemetry.pattern, spec: { status: 200, body: {} } });
  }

  return {
    entry: config.entry,
    duration,
    tick,
    recovery,
    presets,
    faults,
    targets,
    optionalTargets,
    optionalPatterns: optionalTargets.map((t) => pattern(t, null)),
    telemetry,
    routes,
    wsRoutes: Object.entries(config.wsRoutes ?? {}).map(([key, handler]) => ({ pattern: pattern(key, null), handler })),
    latency: config.latency ?? [20, 150],
    actions,
    actionRate: config.actionRate ?? 0.3,
    probes: config.probes ?? {},
    recoveryPresses: config.recoveryPresses ?? [],
    oracles: {
      maxEndpointRate: limit(o.maxEndpointRate, 10),
      maxTotalRate: limit(o.maxTotalRate, 30),
      backoff,
      maxInflight: limit(o.maxInflight, 8),
      maxLoading: window(o.maxLoading, 15_000, "oracles.maxLoading"),
      maxBlank: window(o.maxBlank, 5_000, "oracles.maxBlank"),
      recoverWithin: window(o.recoverWithin, 10_000, "oracles.recoverWithin"),
      appErrors: o.appErrors ?? true,
      unhandledRejections: o.unhandledRejections ?? true,
      maxCommitRate: limit(o.maxCommitRate, 120),
      maxLayoutRate: limit(o.maxLayoutRate, 2000),
      dependencyIsolation: o.dependencyIsolation ?? optionalTargets.length > 0,
      maxWsConnectRate: limit(o.maxWsConnectRate, 5),
      wsBackoff,
    },
    invariants: config.invariants ?? [],
    open: config.open ?? {},
    shrink,
    checkReproducible: config.checkReproducible ?? true,
    traceAll: config.traceAll ?? false,
    handleDialogs: config.handleDialogs ?? presets.includes("a11y-explore"),
    screenshot: config.screenshot ?? null,
  };
}
