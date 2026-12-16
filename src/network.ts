// The simulated network: one route function `open` sends every request to. It answers from the configured
// healthy routes, then lets the scenario's active fault episodes overrule or slow the answer, and records each
// request. Whether a request meets a fault is a hash of (seed, episode, endpoint, nth request to it), so it
// depends on the app's own request sequence, not on anything else that happened in the run.

import type { StubRequest, StubResponse } from "nsh/test";
import type { ResolvedConfig } from "./config";
import { hash32, rng } from "./rng";
import type { CorruptMode, Episode, RequestRecord, Rng, Scenario, TelemetryRecord } from "./types";
import { endpoint, matches, METHODS, pattern } from "./util";
import { parseTelemetryPayload } from "./telemetry";

/** A response that never comes within any scenario: the request hangs. */
const NEVER = 24 * 3_600_000;

export interface NetworkState {
  now: number;
  /** The tick the last step was taken in (-1: none yet). */
  stepTick: number;
  requests: RequestRecord[];
  onRequest?: (record: RequestRecord) => void;
  telemetry?: TelemetryRecord[];
  onTelemetry?: (record: TelemetryRecord) => void;
  /** Internal handler for `http://__nsh_chaos_ws__.invalid/*` WebSocket bridge calls. */
  wsBridge?: (path: string, body: unknown) => { status: number; body: unknown };
}

const WS_BRIDGE_PREFIX = "http://__nsh_chaos_ws__.invalid";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function partialObject(obj: Record<string, unknown>, r: Rng): Record<string, unknown> {
  const keys = Object.keys(obj);
  if (keys.length === 0) return {};
  const copy: Record<string, unknown> = { ...obj };
  // Single wrapper key (e.g. `{ feed: { ... } }` or `{ items: [...] }`): corrupt inside it too.
  if (keys.length === 1) {
    const k = keys[0];
    if (isPlainObject(copy[k])) {
      copy[k] = partialObject(copy[k] as Record<string, unknown>, r);
      return copy;
    }
    if (Array.isArray(copy[k])) {
      copy[k] = r.chance(0.5) ? [] : (copy[k] as unknown[]).map((item) => (isPlainObject(item) ? partialObject(item, r) : null));
      return copy;
    }
  }
  const dropCount = r.int(1, Math.max(1, Math.ceil(keys.length / 2)));
  const pool = [...keys];
  for (let i = 0; i < dropCount && pool.length > 0; i++) {
    const idx = r.int(0, pool.length - 1);
    const k = pool.splice(idx, 1)[0];
    if (r.chance(0.5)) delete copy[k];
    else copy[k] = null;
  }
  return copy;
}

/** Deterministically mutates a healthy response body to simulate partial/malformed upstream data. */
export function corruptBody(body: unknown, mode: CorruptMode, r: Rng): { body: unknown; truncated?: boolean } {
  if (mode === "empty") {
    if (Array.isArray(body)) return { body: [] };
    if (isPlainObject(body)) return { body: {} };
    if (typeof body === "string") return { body: "" };
    return { body: null };
  }
  if (mode === "truncate") {
    const raw = typeof body === "string" ? body : JSON.stringify(body ?? {});
    if (raw.length <= 1) return { body: "{", truncated: true };
    const cut = Math.max(1, Math.min(raw.length - 1, Math.floor(raw.length * (0.3 + r.next() * 0.4))));
    return { body: raw.slice(0, cut), truncated: true };
  }
  if (mode === "graphql-partial") {
    if (isPlainObject(body) && isPlainObject(body.data)) {
      const dataKeys = Object.keys(body.data);
      const nextData = { ...body.data };
      let pathKey = "root";
      if (dataKeys.length > 0) {
        pathKey = r.pick(dataKeys);
        nextData[pathKey] = null;
      }
      const prevErrors = Array.isArray(body.errors) ? body.errors : [];
      return {
        body: {
          ...body,
          data: nextData,
          errors: [...prevErrors, { message: "injected partial failure (nsh-chaos)", path: [pathKey] }],
        },
      };
    }
    const mutated = isPlainObject(body) ? partialObject(body, r) : null;
    return {
      body: {
        data: mutated,
        errors: [{ message: "injected partial failure (nsh-chaos)" }],
      },
    };
  }
  // mode === "partial"
  if (Array.isArray(body)) {
    if (body.length === 0 || r.chance(0.5)) return { body: [] };
    return { body: body.map((item) => (isPlainObject(item) ? partialObject(item, r) : item)) };
  }
  if (isPlainObject(body)) return { body: partialObject(body, r) };
  if (typeof body === "string") return { body: body.slice(0, Math.floor(body.length / 2)) };
  return { body: null };
}

function parseTraceparentTraceId(headers: Record<string, string> | undefined): string | null {
  if (!headers) return null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "traceparent") continue;
    const m = /^[\da-f]{2}-([\da-f]{32})-[\da-f]{16}-[\da-f]{2}(?:-.*)?$/i.exec(v.trim());
    if (m && !/^0+$/.test(m[1])) return m[1].toLowerCase();
  }
  return null;
}

export function createNetwork(cfg: ResolvedConfig, scenario: Scenario, state: NetworkState) {
  const episodes = scenario.episodes
    .filter((e) => e.fault.kind !== "module" && e.fault.kind !== "ws" && e.fault.kind !== "storage")
    .map((e) => ({ e, p: pattern(e.match, null) }));
  const perEndpoint = new Map<string, number>();

  // Synchronous unless a route function answers with a promise: an async hop would let the clock move on
  // before the answer, and the run would no longer depend on the seed alone.
  const route = (req: StubRequest): StubResponse | Promise<StubResponse> => {
    if (state.wsBridge && req.url.startsWith(WS_BRIDGE_PREFIX)) {
      const path = req.url.slice(WS_BRIDGE_PREFIX.length);
      const out = state.wsBridge(path, req.body);
      return { status: out.status, body: out.body, delay: 0 };
    }
    const t = state.now;
    const healthy = cfg.routes.find((x) => matches(x.pattern, req.method, req.url));
    const base = healthy ? (typeof healthy.spec === "function" ? healthy.spec(req) : healthy.spec) : null;
    return base instanceof Promise ? base.then((b) => answer(req, t, healthy, b)) : answer(req, t, healthy, base);
  };

  const answer = (req: StubRequest, t: number, healthy: (typeof cfg.routes)[number] | undefined, base: StubResponse | null): StubResponse => {
    const ep = endpoint(req.method, req.url);
    const nth = perEndpoint.get(ep) ?? 0;
    perEndpoint.set(ep, nth + 1);
    const r = rng(hash32(scenario.seed, "request", ep, nth));

    let res: StubResponse = base ? { ...base } : { error: `nsh-chaos: no route for ${req.method} ${req.url}` };
    if (res.delay === undefined) res.delay = r.range(cfg.latency);

    const applied: string[] = [];
    let terminal = false;
    let hang = false;
    let partsDelay = 0;
    for (const { e, p } of episodes) {
      if (t < e.start || t >= e.end || !matches(p, req.method, req.url)) continue;
      const fr = rng(hash32(scenario.seed, "episode", e.id, ep, nth));
      if (!fr.chance(e.p)) continue;
      const f = e.fault;
      if (f.kind === "latency") {
        res.delay = (res.delay ?? 0) + fr.range(f.delay);
        applied.push(`latency:${f.delay[0]}-${f.delay[1]}`);
        continue;
      }
      if (terminal) continue;
      terminal = true;
      if (f.kind === "status") {
        res = {
          status: f.status,
          headers: f.retryAfter !== undefined ? { "retry-after": String(f.retryAfter), "content-type": "application/json" } : { "content-type": "application/json" },
          body: { error: `injected ${f.status} (nsh-chaos)` },
          delay: fr.range(f.delay ?? [20, 200]),
        };
        applied.push(`status:${f.status}`);
      } else if (f.kind === "error") {
        res = { error: f.message, delay: fr.range(f.delay ?? [20, 300]) };
        applied.push("error");
      } else if (f.kind === "offline") {
        res = { error: "offline (nsh-chaos)", delay: fr.int(0, 20) };
        applied.push("offline");
      } else if (f.kind === "corrupt") {
        if (base && res.error === undefined) {
          const mode: CorruptMode = f.mode ?? "partial";
          const mutated = corruptBody(res.body, mode, fr);
          const headers = { ...(res.headers ?? {}) };
          if (mutated.truncated && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
            headers["content-type"] = "application/json";
          }
          res = {
            ...res,
            headers,
            body: mutated.body,
            delay: f.delay ? fr.range(f.delay) : res.delay,
          };
          applied.push(`corrupt:${mode}`);
        }
      } else if (f.kind === "stream") {
        if (base && res.error === undefined) {
          const wasJson = typeof res.body !== "string";
          const raw = wasJson ? JSON.stringify(res.body ?? "") : (res.body as string);
          const n = Math.max(2, Math.min(f.chunks ?? 4, Math.max(2, raw.length)));
          const segLen = Math.ceil(raw.length / n);
          const segs: string[] = [];
          for (let i = 0; i < raw.length; i += segLen) segs.push(raw.slice(i, i + segLen));
          if (segs.length === 0) segs.push("");
          const stall = f.stall === true;
          const sendSegs = stall && segs.length > 1 ? segs.slice(0, -1) : segs;
          const parts: { body: string; delay?: number }[] = [];
          partsDelay = 0;
          for (let i = 1; i < sendSegs.length; i++) {
            const d = fr.range(f.chunkDelay ?? [200, 1_000]);
            partsDelay += d;
            parts.push({ body: sendSegs[i], delay: d });
          }
          const headers = { ...(res.headers ?? {}) };
          if (wasJson && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
            headers["content-type"] = "application/json";
          }
          res = {
            ...res,
            headers,
            body: sendSegs[0],
            parts,
            open: stall ? true : undefined,
          };
          applied.push(stall ? "stream:stall" : "stream");
        }
      } else {
        res = { status: 200, body: "", delay: NEVER };
        hang = true;
        applied.push("hang");
      }
    }

    const traceId = parseTraceparentTraceId(req.headers);
    const record: RequestRecord = {
      id: state.requests.length,
      t,
      method: req.method,
      url: req.url,
      endpoint: ep,
      faults: applied,
      status: res.error !== undefined || hang ? null : res.status ?? 200,
      error: res.error ?? null,
      hang,
      end: hang || res.open ? null : t + (res.delay ?? 0) + partsDelay,
      unrouted: !healthy,
      cause: state.stepTick === t ? "step" : "app",
      ...(traceId ? { traceId } : {}),
    };
    state.requests.push(record);
    state.onRequest?.(record);

    if (cfg.telemetry && matches(cfg.telemetry.pattern, req.method, req.url)) {
      const parsed = parseTelemetryPayload(req.body, cfg.telemetry.format);
      const telRec: TelemetryRecord = {
        id: state.telemetry?.length ?? 0,
        t,
        url: req.url,
        format: parsed.format,
        spans: parsed.spans,
        errorSpans: parsed.errorSpans,
        errors: parsed.errors,
        delivered: !hang && res.error === undefined && (res.status ?? 200) < 400,
        ...(parsed.spanDetails && parsed.spanDetails.length > 0 ? { spanDetails: parsed.spanDetails } : {}),
      };
      state.telemetry?.push(telRec);
      state.onTelemetry?.(telRec);
    }
    return res;
  };

  const network: Record<string, typeof route> = {};
  for (const m of METHODS) network[`${m} *`] = route;
  return network;
}

export function failed(r: RequestRecord): boolean {
  return r.hang || r.error !== null || (r.status !== null && (r.status >= 500 || r.status === 429));
}

export function activeOffline(episodes: Episode[], t: number): boolean {
  return episodes.some((e) => e.fault.kind === "offline" && t >= e.start && t < e.end);
}
