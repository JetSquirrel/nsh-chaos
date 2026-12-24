// nsh-chaos: deterministic simulation testing for NSH apps. A seed expands to a scenario (network faults,
// lifecycle changes, user actions on virtual time); the app's real code runs it headless under `nsh test`, and
// oracles every networked app should satisfy judge the run. A failing seed is replayed to check it reproduces
// and minimized to the faults and steps that matter.
//
//   import { chaos } from "nsh-chaos";
//   chaos({ entry: "./App.tsx", routes: { "https://api.example.com/*": { body: [] } } }, { seeds: 50 });

import { test } from "nsh/test";
import { resolveConfig, type ResolvedConfig } from "./config";
import { extractCoverage, GuidedScheduler, mutateScenario, type GuidedOptions } from "./coverage";
import { fmt } from "./oracles";
import { PRESETS } from "./presets";
import { runAndExplain } from "./run";
import { generateScenario } from "./scenario";
import type { ChaosConfig, RunResult, Scenario } from "./types";
import { sentinel } from "./util";

export * from "./types";
export { resolveConfig } from "./config";
export { generateScenario } from "./scenario";
export { runScenario, runAndExplain, corruptStorageValue, EPOCH } from "./run";
export { extractCoverage, mutateScenario, GuidedScheduler, type GuidedOptions, type CorpusEntry } from "./coverage";
export { corruptBody } from "./network";
export { PRESETS, PRESET_NAMES, CORE_PRESET_NAMES, WS_PRESET_NAMES } from "./presets";
export { checkWsEvents, corruptFrame, wrapWebSocket, type SocketCallbacks, type SocketHandle, type WrapWebSocketOptions, type WsFindings } from "./ws";
export { checkTelemetry, parseTelemetryPayload, type ParsedTelemetry, type TelemetryFindings } from "./telemetry";
export { hash32, rng } from "./rng";
export { ms } from "./util";

export const VERSION = "0.2.0";

export interface ChaosRun {
  /** How many seeds (counting up from `seed`), or the seeds themselves (20). */
  seeds?: number | number[];
  /** The first seed (1). */
  seed?: number;
  /** Replay these scenarios exactly instead of drawing them from seeds (a minimized one from a report). */
  scenarios?: Scenario[];
  /** Coverage-guided exploration: mutate scenarios that discover new probe transitions or request outcomes (false). */
  guided?: boolean;
  /** Fraction of post-warmup guided runs that mutate a corpus scenario (0.7). */
  mutateRatio?: number;
  /** Each seed's test timeout in ms (600 000: minimizing runs the scenario many times). */
  timeout?: number;
  /** Print each result as a machine-readable line for the nsh-chaos CLI (false). */
  report?: boolean;
  /** The test names' prefix ("chaos"). */
  name?: string;
}

/** Typed identity, for a chaos script: `export default defineChaos({...})`. */
export function defineChaos<T extends Partial<ChaosConfig>>(config: T): T {
  return config;
}

/** A configuration with a script's over it: maps (routes, probes, oracles, open) merge key by key, lists
 * (actions, faults, invariants, recoveryPresses) add up, anything else the script gives wins. */
export function mergeConfig(base: Partial<ChaosConfig>, over: Partial<ChaosConfig>): Partial<ChaosConfig> {
  const out: Record<string, unknown> = { ...base, ...over };
  for (const key of ["routes", "wsRoutes", "probes", "oracles", "open"] as const) {
    if (base[key] || over[key]) out[key] = { ...(base[key] as object), ...(over[key] as object) };
  }
  for (const key of ["actions", "faults", "invariants", "recoveryPresses"] as const) {
    if (base[key] || over[key]) out[key] = [...((base[key] as unknown[]) ?? []), ...((over[key] as unknown[]) ?? [])];
  }
  return out as Partial<ChaosConfig>;
}

function envSeed(): number | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string> } }).process?.env;
  const raw = env?.NSH_CHAOS_SEED;
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined;
}

export function describeResult(result: RunResult): string {
  const lines: string[] = [];
  const shown = new Map<string, number>();
  for (const v of result.violations) {
    const n = (shown.get(v.oracle) ?? 0) + 1;
    shown.set(v.oracle, n);
    if (n <= 3) lines.push(`${v.oracle} at ${fmt(v.t)}: ${v.message}`);
  }
  for (const [oracle, n] of shown) if (n > 3) lines.push(`${oracle}: ${n - 3} more`);
  const s = result.scenario;
  lines.push(`seed ${s.seed} · presets: ${s.presets.join(", ") || "none"} · ${s.episodes.length} episodes, ${s.steps.length} steps · ${result.metrics.requests} requests`);
  if (result.minimized) {
    const m = result.minimized.scenario;
    const what = [
      ...m.episodes.map((e) => {
        const f = e.fault;
        const desc = f.kind === "status"
          ? `status ${f.status}`
          : f.kind === "corrupt"
          ? `corrupt ${f.mode ?? "partial"}`
          : f.kind === "stream"
          ? (f.stall ? "stream stall" : "stream")
          : f.kind === "module"
          ? `module ${f.module}.${f.export}`
          : f.kind === "storage"
          ? `storage ${f.key ?? e.match} (${f.mode ?? "corrupt-json"})`
          : f.kind === "ws"
          ? `ws ${f.action}`
          : f.kind;
        return `${e.source} ${desc} on ${e.match} ${fmt(e.start)}–${fmt(e.end)} p=${e.p}`;
      }),
      ...m.steps.map((x) => `${fmt(x.t)} ${JSON.stringify(x.step)}`),
    ];
    const durNote = m.duration < s.duration ? ` in ${fmt(m.duration)}` : "";
    lines.push(`minimized (${result.minimized.runs} runs${durNote}) to ${what.length === 0 ? "no faults and no steps: it fails on a healthy network" : what.join("; ")}`);
  }
  if (result.reproducible === false) lines.push("NOT reproducible: a second run made other requests or broke other oracles (Math.random, crypto or real time in the app; or, under a request storm, a request recorded one tick later that fell on the other side of a fault window)");
  lines.push(result.mutated
    ? "replay: a guided run mutated this scenario, so the seed alone does not redraw it; use `nsh-chaos replay` on its failure file, or pass `result.scenario` to chaos(config, { scenarios: [...] })"
    : `replay: nsh-chaos run --seed ${s.seed} --seeds 1`);
  return lines.join("\n");
}

/** Declares one `nsh test` test per seed (or scenario): each runs its scenario and fails on any violation. */
export function chaos(config: ChaosConfig, run: ChaosRun = {}): void {
  let cfg: ResolvedConfig;
  try {
    cfg = resolveConfig(config);
  } catch (e) {
    test(`${run.name ?? "chaos"}: configuration`, () => {
      throw e;
    });
    return;
  }
  const name = run.name ?? "chaos";
  const timeout = run.timeout ?? 600_000;
  if (run.scenarios) {
    for (const scenario of run.scenarios) {
      test(`${name} seed ${scenario.seed}`, async () => {
        const result = await runAndExplain(cfg, scenario, run.report ? {
          onPrimaryStart: () => console.log(sentinel("run-start", { seed: scenario.seed })),
          onPrimaryEnd: () => console.log(sentinel("run-end", { seed: scenario.seed })),
        } : undefined);
        if (run.report) console.log(sentinel("result", result));
        if (!result.passed) throw new Error(describeResult(result));
      }, timeout);
    }
    return;
  }
  const first = envSeed() ?? run.seed ?? 1;
  const seeds = Array.isArray(run.seeds) ? run.seeds : Array.from({ length: run.seeds ?? 20 }, (_, i) => first + i);
  const scheduler = run.guided ? new GuidedScheduler(cfg, seeds.length, { mutateRatio: run.mutateRatio }) : null;
  for (const seed of seeds) {
    test(`${name} seed ${seed}`, async () => {
      const next = scheduler ? scheduler.nextScenario(seed) : { scenario: generateScenario(cfg, seed), mutated: false };
      const result = await runAndExplain(cfg, next.scenario, {
        mutated: next.mutated,
        ...(run.report ? {
          onPrimaryStart: () => console.log(sentinel("run-start", { seed })),
          onPrimaryEnd: () => console.log(sentinel("run-end", { seed })),
        } : {}),
      });
      scheduler?.observe(next.scenario, result.coverage);
      if (run.report) console.log(sentinel("result", result));
      if (!result.passed) throw new Error(describeResult(result));
    }, timeout);
  }
}

/** Programmatic coverage-guided driver: runs `seeds` through `GuidedScheduler` and returns results + coverage. */
export async function runGuided(
  config: ChaosConfig,
  seeds: number[],
  opts: GuidedOptions & { onResult?: (result: RunResult) => void } = {},
): Promise<{ results: RunResult[]; coverage: string[]; corpusSize: number; mutatedRuns: number }> {
  const cfg = resolveConfig(config);
  const scheduler = new GuidedScheduler(cfg, seeds.length, opts);
  const results: RunResult[] = [];
  let mutatedRuns = 0;
  for (const seed of seeds) {
    const { scenario, mutated } = scheduler.nextScenario(seed);
    if (mutated) mutatedRuns++;
    const result = await runAndExplain(cfg, scenario, { mutated });
    scheduler.observe(scenario, result.coverage);
    results.push(result);
    opts.onResult?.(result);
  }
  return {
    results,
    coverage: [...scheduler.seen].sort(),
    corpusSize: scheduler.corpus.length,
    mutatedRuns,
  };
}

/** The presets, for `nsh-chaos presets`. */
export function presetList(): { name: string; summary: string }[] {
  return PRESETS.map((p) => ({ name: p.name, summary: p.summary }));
}
