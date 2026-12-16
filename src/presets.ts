// Fault presets: each draws episodes (and steps) for one scenario from its own random stream. A scenario draws a
// random subset of the configured presets, so runs explore their combinations too.

import type { ActionSpec, CorruptMode, Episode, Rng, ScheduledStep, Step, StorageCorruptMode } from "./types";

export interface PresetContext {
  duration: number;
  /** Faults end here; the rest of the run is healthy. */
  faultEnd: number;
  targets: string[];
  optionalTargets: string[];
  storageKeys: string[];
  actions: ActionSpec[];
  actionRate: number;
}

export type Draft = Omit<Episode, "id">;

export interface Preset {
  name: string;
  summary: string;
  draw(rng: Rng, ctx: PresetContext): { episodes: Draft[]; steps: ScheduledStep[] };
}

/** A window starting in `[startMin, startMax]` lasting `[lenMin, lenMax]`, cut at the end of faults. Two in
 * five start at 0 instead, so the faults meet the requests an app makes as it opens (many make no others). */
function span(rng: Rng, ctx: PresetContext, start: [number, number], len: [number, number]): { start: number; end: number } {
  const s = rng.chance(0.4) ? 0 : Math.min(rng.range(start), Math.max(0, ctx.faultEnd - 1000));
  return { start: s, end: Math.min(ctx.faultEnd, s + rng.range(len)) };
}

/** Times of a Poisson process of `rate` per second in `[from, to)`. */
export function arrivals(rng: Rng, rate: number, from: number, to: number): number[] {
  const out: number[] = [];
  if (rate <= 0) return out;
  let t = from;
  for (;;) {
    t += Math.max(1, Math.round((-Math.log(1 - rng.next()) / rate) * 1000));
    if (t >= to) return out;
    out.push(t);
  }
}

/** The steps of one draw from the action vocabulary at time `t`. */
export function stepsOf(rng: Rng, action: ActionSpec, t: number, ctx: PresetContext): ScheduledStep[] {
  const at = (step: Step, when = t): ScheduledStep => ({ t: when, step });
  if ("press" in action) return [at({ press: action.press })];
  if ("type" in action) {
    const texts = Array.isArray(action.text) ? action.text : [action.text];
    return [at({ type: action.type, text: rng.pick(texts) })];
  }
  if ("scroll" in action) return [at({ scroll: action.scroll, distance: action.distance ?? rng.pick([-400, 400]) })];
  if ("back" in action) return [at({ back: true })];
  if ("host" in action) return [at({ host: action.host, data: action.data })];
  if ("lifecycle" in action) {
    const back = Math.min(ctx.faultEnd, t + rng.int(500, 10_000));
    return [at({ lifecycle: "background" }), at({ lifecycle: "active" }, back)];
  }
  if ("explore" in action) return [at({ explore: rng.int(0, 2 ** 31 - 1) })];
  if ("viewport" in action) return [at({ viewport: rng.pick(action.viewport) })];
  if ("colorScheme" in action) return [at({ colorScheme: rng.pick(["dark", "light"] as const) })];
  return [at({ custom: action.custom, seed: rng.int(0, 2 ** 31 - 1) })];
}

export function drawAction(rng: Rng, actions: ActionSpec[]): ActionSpec {
  const total = actions.reduce((sum, a) => sum + (a.weight ?? 1), 0);
  let x = rng.next() * total;
  for (const a of actions) {
    x -= a.weight ?? 1;
    if (x < 0) return a;
  }
  return actions[actions.length - 1];
}

export const PRESETS: Preset[] = [
  {
    name: "flaky-network",
    summary: "connection resets on ~20% of requests and slow responses (0.3–3 s) on ~40%, for most of the run",
    draw(rng, ctx) {
      const w = span(rng, ctx, [0, 5_000], [ctx.faultEnd, ctx.faultEnd]);
      const match = rng.pick(ctx.targets);
      return {
        episodes: [
          { source: "flaky-network", ...w, match, p: 0.2, fault: { kind: "error", message: "connection reset (nsh-chaos)", delay: [20, 300] } },
          { source: "flaky-network", ...w, match, p: 0.4, fault: { kind: "latency", delay: [300, 3_000] } },
        ],
        steps: [],
      };
    },
  },
  {
    name: "upstream-503-storm",
    summary: "the upstream answers 503 to ~90% of requests for 10–30 s, then 429 with Retry-After for a while",
    draw(rng, ctx) {
      const w = span(rng, ctx, [500, 8_000], [10_000, 30_000]);
      const match = rng.pick(ctx.targets);
      const throttleEnd = Math.min(ctx.faultEnd, w.end + rng.int(2_000, 8_000));
      const episodes: Draft[] = [
        { source: "upstream-503-storm", ...w, match, p: 0.9, fault: { kind: "status", status: 503, delay: [20, 200] } },
        { source: "upstream-503-storm", start: w.end, end: throttleEnd, match, p: 0.7, fault: { kind: "status", status: 429, retryAfter: rng.int(1, 4), delay: [10, 50] } },
      ];
      return { episodes: episodes.filter((e) => e.end > e.start), steps: [] };
    },
  },
  {
    name: "slow-loris",
    summary: "for 10–30 s, half the requests never answer and the others take 5–20 s",
    draw(rng, ctx) {
      const w = span(rng, ctx, [0, 10_000], [10_000, 30_000]);
      const match = rng.pick(ctx.targets);
      return {
        episodes: [
          { source: "slow-loris", ...w, match, p: 0.5, fault: { kind: "hang" } },
          { source: "slow-loris", ...w, match, p: 1, fault: { kind: "latency", delay: [5_000, 20_000] } },
        ],
        steps: [],
      };
    },
  },
  {
    name: "outage",
    summary: "the device goes offline for 5–20 s: the network state says so and every request fails",
    draw(rng, ctx) {
      const w = span(rng, ctx, [2_000, 15_000], [5_000, 20_000]);
      return { episodes: [{ source: "outage", ...w, match: "*", p: 1, fault: { kind: "offline" } }], steps: [] };
    },
  },
  {
    name: "lifecycle",
    summary: "the user leaves the app and comes back, 1–3 times",
    draw(rng, ctx) {
      const steps: ScheduledStep[] = [];
      for (let i = rng.int(1, 3); i > 0; i--) {
        steps.push(...stepsOf(rng, { lifecycle: "cycle" }, rng.int(0, ctx.faultEnd - 1), ctx));
      }
      return { episodes: [], steps };
    },
  },
  {
    name: "route-churn",
    summary: "the user acts four times as often as `actionRate` says while requests are in flight",
    draw(rng, ctx) {
      const steps: ScheduledStep[] = [];
      for (const t of arrivals(rng, ctx.actionRate * 4, 0, ctx.faultEnd)) {
        steps.push(...stepsOf(rng, drawAction(rng, ctx.actions), t, ctx));
      }
      return { episodes: [], steps };
    },
  },
  {
    name: "corrupt-data",
    summary: "200 responses arrive with missing/null fields, empty payloads, truncated JSON, or GraphQL partial errors",
    draw(rng, ctx) {
      const w = span(rng, ctx, [0, 8_000], [10_000, 30_000]);
      const match = rng.pick(ctx.targets);
      const mode = rng.pick<CorruptMode>(["partial", "empty", "truncate", "graphql-partial"]);
      return {
        episodes: [{ source: "corrupt-data", ...w, match, p: 0.7, fault: { kind: "corrupt", mode } }],
        steps: [],
      };
    },
  },
  {
    name: "stream-stall",
    summary: "responses arrive in slow chunks and half of them stall mid-stream without closing",
    draw(rng, ctx) {
      const w = span(rng, ctx, [0, 8_000], [10_000, 25_000]);
      const match = rng.pick(ctx.targets);
      return {
        episodes: [
          { source: "stream-stall", ...w, match, p: 0.5, fault: { kind: "stream", chunks: 4, chunkDelay: [300, 1_500], stall: true } },
          { source: "stream-stall", ...w, match, p: 0.8, fault: { kind: "stream", chunks: 4, chunkDelay: [200, 1_000], stall: false } },
        ],
        steps: [],
      };
    },
  },
  {
    name: "optional-outage",
    summary: "non-critical (`optionalTargets`) endpoints fail, hang, or return partial data; core flows must stay healthy",
    draw(rng, ctx) {
      const w = span(rng, ctx, [0, 4_000], [ctx.faultEnd, ctx.faultEnd]);
      const episodes: Draft[] = [];
      for (const match of ctx.optionalTargets) {
        const pick = rng.int(0, 2);
        const fault = pick === 0
          ? { kind: "status" as const, status: 503, delay: [20, 200] as [number, number] }
          : pick === 1
          ? { kind: "hang" as const }
          : { kind: "corrupt" as const, mode: rng.pick<CorruptMode>(["partial", "empty", "graphql-partial"]) };
        episodes.push({ source: "optional-outage", ...w, match, p: 1, fault });
      }
      return { episodes, steps: [] };
    },
  },
  {
    name: "clock-skew",
    summary: "system wall time jumps backward or forward (NTP step, manual clock change, DST)",
    draw(rng, ctx) {
      const steps: ScheduledStep[] = [];
      const count = rng.int(1, 3);
      const shifts = [-3_600_000, -300_000, -60_000, 60_000, 3_600_000, 86_400_000];
      for (let i = 0; i < count; i++) {
        const t = rng.int(500, Math.max(500, ctx.faultEnd - 1_000));
        steps.push({ t, step: { clockSkew: rng.pick(shifts) } });
      }
      return { episodes: [], steps };
    },
  },
  {
    name: "sleep-wake",
    summary: "the device sleeps and wakes up via fastForward + wake(), firing due timers in a burst",
    draw(rng, ctx) {
      const steps: ScheduledStep[] = [];
      const maxStart = Math.max(1_000, Math.floor(ctx.faultEnd * 0.5));
      const t = rng.int(1_000, maxStart);
      const maxSleep = Math.max(1_000, Math.min(15_000, ctx.faultEnd - t - 1_000));
      if (maxSleep >= 1_000) {
        steps.push({ t, step: { sleep: rng.int(1_000, maxSleep) } });
      }
      return { episodes: [], steps };
    },
  },
  {
    name: "image-outage",
    summary: "all remote images fail to load (`app.failImages`)",
    draw(rng, ctx) {
      const t = rng.chance(0.5) ? 0 : rng.int(0, Math.max(0, Math.floor(ctx.faultEnd / 3)));
      return { episodes: [], steps: [{ t, step: { failImages: "*" } }] };
    },
  },
  {
    name: "env-churn",
    summary: "viewport resizes/rotations and dark/light color scheme switches happen mid-flight",
    draw(rng, ctx) {
      const viewports: [number, number][] = [[390, 844], [844, 390], [320, 568], [768, 1024], [1280, 720]];
      const steps: ScheduledStep[] = [];
      for (let i = rng.int(2, 5); i > 0; i--) {
        const t = rng.int(200, Math.max(200, ctx.faultEnd - 500));
        if (rng.chance(0.6)) steps.push({ t, step: { viewport: rng.pick(viewports) } });
        else steps.push({ t, step: { colorScheme: rng.pick(["dark", "light"] as const) } });
      }
      return { episodes: [], steps };
    },
  },
  {
    name: "a11y-explore",
    summary: "deterministically presses controls, fuzz-types & submits inputs, scrolls and navigates back via `app.accessibility()`",
    draw(rng, ctx) {
      const steps: ScheduledStep[] = [];
      const rate = Math.max(ctx.actionRate, 0.4);
      for (const t of arrivals(rng, rate, 200, ctx.faultEnd)) {
        steps.push({ t, step: { explore: rng.int(0, 2 ** 31 - 1) } });
      }
      return { episodes: [], steps };
    },
  },
  {
    name: "storage-corrupt",
    summary: "corrupts `open.storage` keys at startup (invalid JSON, empty, truncated, wrong type, null fields) to catch cold-start crashes",
    draw(rng, ctx) {
      if (ctx.storageKeys.length === 0) return { episodes: [], steps: [] };
      const modes: StorageCorruptMode[] = ["corrupt-json", "empty", "truncate", "wrong-type", "null-fields"];
      const episodes: Draft[] = [];
      const chosenKeys = ctx.storageKeys.filter(() => rng.chance(0.5));
      if (chosenKeys.length === 0) chosenKeys.push(rng.pick(ctx.storageKeys));
      const end = Math.min(ctx.faultEnd, 1_000);
      for (const key of chosenKeys) {
        const mode = rng.pick(modes);
        episodes.push({
          source: "storage-corrupt",
          start: 0,
          end: Math.max(100, end),
          match: key,
          p: 1,
          fault: { kind: "storage", key, mode },
        });
      }
      return { episodes, steps: [] };
    },
  },
  {
    name: "ws-disconnect-storm",
    summary: "drops active WebSockets abnormally (1006) and rejects 70–90% of reconnect handshakes for 10–25 s",
    draw(rng, ctx) {
      const w = span(rng, ctx, [500, 8_000], [10_000, 25_000]);
      const match = rng.pick(ctx.targets);
      return {
        episodes: [
          { source: "ws-disconnect-storm", ...w, match, p: 1, fault: { kind: "ws", action: "drop", code: 1006, reason: "connection reset (nsh-chaos)" } },
          { source: "ws-disconnect-storm", ...w, match, p: rng.chance(0.5) ? 0.9 : 0.7, fault: { kind: "ws", action: "reject", code: 1006, reason: "503 upstream unavailable (nsh-chaos)" } },
        ],
        steps: [],
      };
    },
  },
  {
    name: "ws-frame-chaos",
    summary: "injects WebSocket frame jitter (100–1,500 ms), out-of-order delivery, ~15% silent frame drops and ~10% corrupted frames",
    draw(rng, ctx) {
      const w = span(rng, ctx, [0, 6_000], [10_000, 30_000]);
      const match = rng.pick(ctx.targets);
      const mode = rng.pick<CorruptMode>(["partial", "empty", "truncate"]);
      return {
        episodes: [
          { source: "ws-frame-chaos", ...w, match, p: 0.4, fault: { kind: "ws", action: "delay", direction: "in", delay: [100, 1_500] } },
          { source: "ws-frame-chaos", ...w, match, p: 0.25, fault: { kind: "ws", action: "reorder", direction: "in", delay: [150, 600] } },
          { source: "ws-frame-chaos", ...w, match, p: 0.15, fault: { kind: "ws", action: "drop-frame", direction: "in" } },
          { source: "ws-frame-chaos", ...w, match, p: 0.1, fault: { kind: "ws", action: "corrupt", direction: "in", corruptMode: mode } },
        ],
        steps: [],
      };
    },
  },
  {
    name: "ws-blackhole",
    summary: "creates a half-open silent WebSocket for 15–30 s (no close frame, pings unanswered) to test heartbeat timeouts",
    draw(rng, ctx) {
      const w = span(rng, ctx, [1_000, 10_000], [15_000, 30_000]);
      const match = rng.pick(ctx.targets);
      return {
        episodes: [
          { source: "ws-blackhole", ...w, match, p: 1, fault: { kind: "ws", action: "blackhole" } },
        ],
        steps: [],
      };
    },
  },
];

export const CORE_PRESET_NAMES = [
  "flaky-network",
  "upstream-503-storm",
  "slow-loris",
  "outage",
  "lifecycle",
  "route-churn",
];

export const WS_PRESET_NAMES = [
  "ws-disconnect-storm",
  "ws-frame-chaos",
  "ws-blackhole",
];

export const PRESET_NAMES = PRESETS.map((p) => p.name);
