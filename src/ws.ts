// Deterministic WebSocket chaos engine, standalone socket middleware, and WebSocket reliability oracles.
// Pure TypeScript with zero `nsh` or `nsh/test` runtime imports so it works in both test and app realms.

import type { ResolvedConfig } from "./config";
import { corruptBody } from "./network";
import { fmt } from "./oracles";
import { hash32, rng } from "./rng";
import type {
  CorruptMode,
  Episode,
  Rng,
  Scenario,
  Violation,
  WsEventKind,
  WsFaultAction,
  WsRecord,
  WsRouteContext,
  WsRouteHandler,
} from "./types";
import { matches, pattern, type Pattern } from "./util";

/** Internal HTTP bridge origin intercepted by `src/network.ts` without polluting HTTP request logs. */
export const WS_BRIDGE_ORIGIN = "http://__nsh_chaos_ws__.invalid";
/** Host event channel (`app.host.send` -> `host.on`) used to push downstream WS events to the app. */
export const WS_HOST_EVENT = "nsh-chaos:ws";

export type WsBridgeDownstream =
  | { kind: "open"; connId: number }
  | { kind: "message"; connId: number; data: string }
  | { kind: "close"; connId: number; code: number; reason: string }
  | { kind: "error"; connId: number; message: string };

export interface WsState {
  now: number;
  stepTick: number;
  events: WsRecord[];
  onEvent?: (record: WsRecord) => void;
}

type WsFault = Extract<Episode["fault"], { kind: "ws" }>;

/** Deterministically mutates a WebSocket text frame (JSON-aware, falling back to string truncation). */
export function corruptFrame(data: string, mode: CorruptMode, r: Rng): string {
  try {
    const parsed = JSON.parse(data);
    const { body } = corruptBody(parsed, mode, r);
    return typeof body === "string" ? body : JSON.stringify(body);
  } catch {
    if (mode === "empty") return "";
    if (data.length <= 1) return "";
    const cut = Math.max(1, Math.min(data.length - 1, Math.floor(data.length * (0.3 + r.next() * 0.4))));
    return data.slice(0, cut);
  }
}

function directionMatches(fault: WsFault, dir: "in" | "out"): boolean {
  const target = fault.direction ?? "in";
  return target === "both" || target === dir;
}

function normalizeWsUrl(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}

interface ActiveConn {
  connId: number;
  url: string;
  endpoint: string;
  open: boolean;
  closed: boolean;
  handler: WsRouteHandler | null;
  ctx: WsRouteContext;
  inSeq: number;
  outSeq: number;
  /** Episodes already evaluated for a mid-session `drop` on this connection. */
  dropEvaluated: Set<number>;
  /** Episodes already logged as entering `blackhole` on this connection. */
  blackholeLogged: Set<number>;
}

export interface WsChaosHub {
  handleBridge(path: string, body: unknown): { status: number; body: unknown };
  onTick(now: number): void;
  closeAll(): void;
}

/** Creates the test-realm WebSocket chaos hub wired into `runScenario`. */
export function createWsHub(
  cfg: ResolvedConfig,
  scenario: Scenario,
  state: WsState,
  emitDownstream: (msg: WsBridgeDownstream) => void,
  scheduleTimer: (at: number, fire: () => void) => void,
): WsChaosHub {
  const wsEpisodes = scenario.episodes
    .filter((e) => e.fault.kind === "ws" || e.fault.kind === "offline")
    .map((e) => ({ episode: e, pat: pattern(e.match, null) }));

  const conns = new Map<number, ActiveConn>();
  const connectCounts = new Map<string, number>();
  let nextConnId = 1;
  let nextEventId = 0;

  const record = (
    connId: number,
    url: string,
    kind: WsEventKind,
    fault: string | null,
    extra: { code?: number; detail?: string; cause?: "app" | "step" } = {},
  ) => {
    const ev: WsRecord = {
      id: nextEventId++,
      connId,
      t: state.now,
      url: normalizeWsUrl(url),
      kind,
      fault,
      ...extra,
    };
    state.events.push(ev);
    state.onEvent?.(ev);
  };

  const activeMatching = (url: string, at = state.now) =>
    wsEpisodes.filter(({ episode, pat }) => at >= episode.start && at < episode.end && matches(pat, "GET", url));

  const isBlackholed = (conn: ActiveConn): { ep: Episode; label: string } | null => {
    for (const { episode } of activeMatching(conn.url)) {
      if (episode.fault.kind === "ws" && episode.fault.action === "blackhole") {
        const hit = rng(hash32(scenario.seed, "ws-blackhole", episode.id, conn.endpoint, conn.connId)).chance(episode.p);
        if (hit) {
          if (!conn.blackholeLogged.has(episode.id)) {
            conn.blackholeLogged.add(episode.id);
            record(conn.connId, conn.url, "blackhole", "ws:blackhole");
          }
          return { ep: episode, label: "ws:blackhole" };
        }
      }
    }
    return null;
  };

  const closeServerSide = (conn: ActiveConn, code: number, reason: string, droppedFault: string | null) => {
    if (conn.closed) return;
    conn.closed = true;
    conn.open = false;
    record(conn.connId, conn.url, droppedFault ? "drop" : "close", droppedFault, { code, detail: reason || undefined });
    emitDownstream({ kind: "close", connId: conn.connId, code, reason });
    conn.handler?.onClose?.(conn.ctx);
  };

  const serverSend = (conn: ActiveConn, rawData: string) => {
    if (conn.closed) return;
    const seq = conn.inSeq++;
    const bh = isBlackholed(conn);
    if (bh) {
      record(conn.connId, conn.url, "drop-frame", bh.label, { detail: "in:blackhole" });
      return;
    }
    let data = rawData;
    let delayMs = 0;
    let reorderDelay = 0;
    let faultLabel: string | null = null;
    for (const { episode } of activeMatching(conn.url)) {
      if (episode.fault.kind === "offline") {
        record(conn.connId, conn.url, "drop-frame", "offline", { detail: "in:offline" });
        return;
      }
      if (episode.fault.kind !== "ws") continue;
      const f = episode.fault;
      if (!directionMatches(f, "in")) continue;
      const r = rng(hash32(scenario.seed, "ws-in", episode.id, conn.endpoint, conn.connId, seq));
      if (!r.chance(episode.p)) continue;
      if (f.action === "drop-frame") {
        record(conn.connId, conn.url, "drop-frame", "ws:drop-frame", { detail: "in" });
        return;
      }
      if (f.action === "corrupt") {
        const mode = f.corruptMode ?? "truncate";
        data = corruptFrame(data, mode, r.fork("corrupt"));
        faultLabel = `ws:corrupt:${mode}`;
        record(conn.connId, conn.url, "corrupt", faultLabel, { detail: "in" });
      } else if (f.action === "reorder") {
        // Delay every even-matched frame past its follower so frames arrive out of order.
        const d = r.range(f.delay ?? [150, 600]);
        reorderDelay = Math.max(reorderDelay, d);
        faultLabel = "ws:reorder";
        record(conn.connId, conn.url, "reorder", faultLabel, { detail: `in:+${d}ms` });
      } else if (f.action === "delay") {
        const d = r.range(f.delay ?? [100, 1_500]);
        delayMs += d;
        faultLabel = faultLabel ?? "ws:delay";
        record(conn.connId, conn.url, "delay", "ws:delay", { detail: `in:+${d}ms` });
      }
    }
    const totalDelay = delayMs + reorderDelay;
    const deliver = () => {
      if (conn.closed) return;
      if (isBlackholed(conn)) {
        record(conn.connId, conn.url, "drop-frame", "ws:blackhole", { detail: "in:blackhole" });
        return;
      }
      record(conn.connId, conn.url, "in", faultLabel);
      emitDownstream({ kind: "message", connId: conn.connId, data });
    };
    if (totalDelay > 0) scheduleTimer(state.now + totalDelay, deliver);
    else deliver();
  };

  const handleConnect = (url: string) => {
    const connId = nextConnId++;
    const epUrl = normalizeWsUrl(url);
    const nth = connectCounts.get(epUrl) ?? 0;
    connectCounts.set(epUrl, nth + 1);
    const cause: "app" | "step" = state.now === state.stepTick ? "step" : "app";
    record(connId, url, "connect", null, { cause });

    // Check offline and ws:reject faults.
    for (const { episode } of activeMatching(url)) {
      if (episode.fault.kind === "offline") {
        const msg = "offline (nsh-chaos)";
        record(connId, url, "reject", "offline", { code: 1006, detail: msg });
        emitDownstream({ kind: "error", connId, message: msg });
        emitDownstream({ kind: "close", connId, code: 1006, reason: msg });
        return { connId, ok: false, error: msg };
      }
      if (episode.fault.kind === "ws" && episode.fault.action === "reject") {
        const r = rng(hash32(scenario.seed, "ws-reject", episode.id, epUrl, nth));
        if (r.chance(episode.p)) {
          const msg = episode.fault.reason ?? "websocket handshake rejected (nsh-chaos)";
          const code = episode.fault.code ?? 1006;
          record(connId, url, "reject", "ws:reject", { code, detail: msg });
          emitDownstream({ kind: "error", connId, message: msg });
          emitDownstream({ kind: "close", connId, code, reason: msg });
          return { connId, ok: false, error: msg };
        }
      }
    }

    const route = cfg.wsRoutes.find((rt) => matches(rt.pattern, "GET", url));
    const conn: ActiveConn = {
      connId,
      url,
      endpoint: epUrl,
      open: false,
      closed: false,
      handler: route?.handler ?? null,
      ctx: {
        url,
        connId,
        send: (d: string) => serverSend(conn, d),
        close: (code = 1000, reason = "") => closeServerSide(conn, code, reason, null),
      },
      inSeq: 0,
      outSeq: 0,
      dropEvaluated: new Set(),
      blackholeLogged: new Set(),
    };
    conns.set(connId, conn);

    const handshakeDelay = rng(hash32(scenario.seed, "ws-open", epUrl, nth)).range(cfg.latency);
    const openNow = () => {
      if (conn.closed) return;
      conn.open = true;
      record(connId, url, "open", null);
      emitDownstream({ kind: "open", connId });
      conn.handler?.onOpen?.(conn.ctx);
    };
    if (handshakeDelay > 0) scheduleTimer(state.now + handshakeDelay, openNow);
    else openNow();
    return { connId, ok: true };
  };

  const handleClientSend = (connId: number, rawData: string) => {
    const conn = conns.get(connId);
    if (!conn || conn.closed) return { ok: false, error: "ERR_SOCKET_CLOSED" };
    const seq = conn.outSeq++;
    const bh = isBlackholed(conn);
    if (bh) {
      record(connId, conn.url, "drop-frame", bh.label, { detail: "out:blackhole" });
      return { ok: true };
    }
    let data = rawData;
    let delayMs = 0;
    let faultLabel: string | null = null;
    for (const { episode } of activeMatching(conn.url)) {
      if (episode.fault.kind === "offline") {
        record(connId, conn.url, "drop-frame", "offline", { detail: "out:offline" });
        return { ok: true };
      }
      if (episode.fault.kind !== "ws") continue;
      const f = episode.fault;
      if (!directionMatches(f, "out")) continue;
      const r = rng(hash32(scenario.seed, "ws-out", episode.id, conn.endpoint, conn.connId, seq));
      if (!r.chance(episode.p)) continue;
      if (f.action === "drop-frame") {
        record(connId, conn.url, "drop-frame", "ws:drop-frame", { detail: "out" });
        return { ok: true };
      }
      if (f.action === "corrupt") {
        const mode = f.corruptMode ?? "truncate";
        data = corruptFrame(data, mode, r.fork("corrupt"));
        faultLabel = `ws:corrupt:${mode}`;
        record(connId, conn.url, "corrupt", faultLabel, { detail: "out" });
      } else if (f.action === "delay" || f.action === "reorder") {
        const d = r.range(f.delay ?? [100, 1_500]);
        delayMs += d;
        faultLabel = faultLabel ?? `ws:${f.action}`;
        record(connId, conn.url, f.action, `ws:${f.action}`, { detail: `out:+${d}ms` });
      }
    }
    const deliver = () => {
      if (conn.closed) return;
      if (isBlackholed(conn)) {
        record(connId, conn.url, "drop-frame", "ws:blackhole", { detail: "out:blackhole" });
        return;
      }
      record(connId, conn.url, "out", faultLabel);
      conn.handler?.onMessage?.(data, conn.ctx);
    };
    if (delayMs > 0) scheduleTimer(state.now + delayMs, deliver);
    else deliver();
    return { ok: true };
  };

  const handleClientClose = (connId: number, code = 1000, reason = "") => {
    const conn = conns.get(connId);
    if (!conn || conn.closed) return { ok: true };
    conn.closed = true;
    conn.open = false;
    record(connId, conn.url, "close", null, { code, detail: reason || undefined });
    conn.handler?.onClose?.(conn.ctx);
    return { ok: true };
  };

  return {
    handleBridge(path: string, body: unknown) {
      const msg = (typeof body === "string" ? JSON.parse(body) : body ?? {}) as Record<string, unknown>;
      if (path === "/connect") {
        return { status: 200, body: handleConnect(String(msg.url ?? "ws://unknown")) };
      }
      if (path === "/send") {
        return { status: 200, body: handleClientSend(Number(msg.connId), String(msg.data ?? "")) };
      }
      if (path === "/close") {
        return { status: 200, body: handleClientClose(Number(msg.connId), msg.code !== undefined ? Number(msg.code) : 1000, String(msg.reason ?? "")) };
      }
      return { status: 404, body: { ok: false, error: `unknown ws bridge path: ${path}` } };
    },
    onTick(now: number) {
      for (const conn of conns.values()) {
        if (conn.closed || !conn.open) continue;
        for (const { episode } of activeMatching(conn.url, now)) {
          if (episode.fault.kind === "offline") {
            if (conn.dropEvaluated.has(episode.id)) continue;
            conn.dropEvaluated.add(episode.id);
            closeServerSide(conn, 1006, "offline (nsh-chaos)", "offline");
            break;
          }
          if (episode.fault.kind === "ws" && episode.fault.action === "drop") {
            if (conn.dropEvaluated.has(episode.id)) continue;
            conn.dropEvaluated.add(episode.id);
            const hit = rng(hash32(scenario.seed, "ws-drop", episode.id, conn.endpoint, conn.connId)).chance(episode.p);
            if (hit) {
              const code = episode.fault.code ?? 1006;
              const reason = episode.fault.reason ?? "connection dropped (nsh-chaos)";
              closeServerSide(conn, code, reason, "ws:drop");
              break;
            }
          } else if (episode.fault.kind === "ws" && episode.fault.action === "blackhole") {
            isBlackholed(conn);
          }
        }
      }
    },
    closeAll() {
      for (const conn of conns.values()) {
        if (!conn.closed) {
          conn.closed = true;
          conn.open = false;
          conn.handler?.onClose?.(conn.ctx);
        }
      }
      conns.clear();
    },
  };
}

// ----- WebSocket reliability oracles -----

function peakRate(times: number[], width: number): { peak: number; at: number } {
  let peak = 0;
  let at = 0;
  let lo = 0;
  for (let hi = 0; hi < times.length; hi++) {
    while (times[hi] - times[lo] >= width) lo++;
    if (hi - lo + 1 > peak) {
      peak = hi - lo + 1;
      at = times[hi];
    }
  }
  return { peak, at };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s[Math.floor((s.length - 1) / 2)];
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
}

export interface WsFindings {
  violations: Violation[];
  wsConnects: number;
  wsFailedConnects: number;
  maxWsConnectRate: number;
  wsFramesIn: number;
  wsFramesOut: number;
  wsDroppedFrames: number;
  signature: string;
}

/** Checks generic WebSocket reliability properties (`ws-reconnect-storm`, `ws-reconnect-backoff`) over a run's WS log. */
export function checkWsEvents(cfg: ResolvedConfig, events: WsRecord[]): WsFindings {
  const violations: Violation[] = [];
  const o = cfg.oracles;
  const connects = events.filter((e) => e.kind === "connect");
  const wsFailedConnects = events.filter((e) => e.kind === "reject").length;
  const wsFramesIn = events.filter((e) => e.kind === "in").length;
  const wsFramesOut = events.filter((e) => e.kind === "out").length;
  const wsDroppedFrames = events.filter((e) => e.kind === "drop-frame").length;

  const byUrl = new Map<string, WsRecord[]>();
  for (const ev of events) {
    const list = byUrl.get(ev.url);
    if (list) list.push(ev);
    else byUrl.set(ev.url, [ev]);
  }

  let maxWsConnectRate = 0;
  for (const [url, list] of byUrl) {
    const connTimes = list.filter((e) => e.kind === "connect").map((e) => e.t);
    const rate = peakRate(connTimes, 1000);
    maxWsConnectRate = Math.max(maxWsConnectRate, rate.peak);
    if (o.maxWsConnectRate !== null && rate.peak > o.maxWsConnectRate) {
      violations.push({
        oracle: "ws-reconnect-storm",
        t: rate.at,
        message: `${url}: ${rate.peak} WebSocket connect attempts in 1 s (limit ${o.maxWsConnectRate})`,
      });
    }
  }

  if (o.wsBackoff !== null) {
    const b = o.wsBackoff;
    for (const [url, list] of byUrl) {
      const streaks: { at: number; gaps: number[] }[] = [];
      let current: { at: number; gaps: number[] } | null = null;
      let lastFailureAt: number | null = null;
      for (const ev of list) {
        if (ev.kind === "reject" || ev.kind === "drop") {
          lastFailureAt = ev.t;
        } else if (ev.kind === "open") {
          // A clean open resets only if the next event isn't an immediate drop; keep streak open until a frame succeeds or clean close.
        } else if (ev.kind === "in") {
          lastFailureAt = null;
          current = null;
        } else if (ev.kind === "connect") {
          if (ev.cause === "step") {
            current = null;
            lastFailureAt = null;
            continue;
          }
          if (lastFailureAt !== null) {
            const gap = Math.max(0, ev.t - lastFailureAt);
            if (!current) streaks.push((current = { at: ev.t, gaps: [] }));
            current.gaps.push(gap);
          } else {
            current = null;
          }
        }
      }
      const bad: { at: number; reason: string }[] = [];
      for (const s of streaks) {
        if (s.gaps.length < b.minStreak) continue;
        const med = median(s.gaps);
        if (med < b.minGap - cfg.tick) {
          bad.push({
            at: s.at,
            reason: `${url} reconnected ${s.gaps.length} times in a row while failing, waiting ${Math.round(med)} ms (median); at least ${b.minGap} ms expected`,
          });
        } else if (s.gaps.length >= 6) {
          const early = mean(s.gaps.slice(0, 3));
          const late = mean(s.gaps.slice(3, 6));
          if (late + cfg.tick < b.cap && late + cfg.tick < early * b.growth) {
            bad.push({
              at: s.at,
              reason: `${url} reconnected ${s.gaps.length} times without backing off (reconnects 1–3 averaged ${Math.round(early)} ms, 4–6 averaged ${Math.round(late)} ms)`,
            });
          }
        }
      }
      if (bad.length > 0) {
        const more = bad.length > 1 ? ` (and ${bad.length - 1} more streak${bad.length === 2 ? "" : "s"} like it)` : "";
        violations.push({ oracle: "ws-reconnect-backoff", t: bad[0].at, message: bad[0].reason + more });
      }
    }
  }

  let sig = 0;
  for (const e of events) sig = hash32(sig, e.url, e.kind, e.fault ?? "", e.code ?? 0);

  return {
    violations,
    wsConnects: connects.length,
    wsFailedConnects,
    maxWsConnectRate,
    wsFramesIn,
    wsFramesOut,
    wsDroppedFrames,
    signature: sig.toString(16).padStart(8, "0"),
  };
}

// ----- Standalone deterministic WebSocket chaos middleware -----

/** Callback-based socket events (matches Eta's `WireSocketEvents` and similar client transports). */
export interface SocketCallbacks {
  open?: () => void;
  message?: (data: string) => void;
  close?: (code?: number, reason?: string) => void;
  error?: (error: Error) => void;
}

/** Minimal bidirectional socket handle returned by a socket factory. */
export interface SocketHandle {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface WrapWebSocketOptions {
  seed: number;
  episodes: readonly Episode[];
  /** Returns current virtual time in ms (default: `Date.now() - startTime`). */
  now?: () => number;
  /** Optional hook receiving every chaotic WS event for assertions or logging. */
  onEvent?: (event: WsRecord) => void;
}

/**
 * Wraps any callback-based socket factory (e.g., `createHost({ openSocket: wrapWebSocket(openSocket, opts) })`)
 * with deterministic seeded WebSocket chaos (`reject`, `drop`, `delay`, `drop-frame`, `reorder`, `corrupt`,
 * `blackhole`, `offline`) using the active clock's timers (`setTimeout`). Works standalone without the CLI bridge.
 */
export function wrapWebSocket<Addr extends string | { origin?: string; url?: string }>(
  factory: (address: Addr, events: SocketCallbacks) => SocketHandle,
  options: WrapWebSocketOptions,
): (address: Addr, events: SocketCallbacks) => SocketHandle {
  const startWall = Date.now();
  const now = options.now ?? (() => Math.max(0, Date.now() - startWall));
  const wsEpisodes = options.episodes
    .filter((e) => e.fault.kind === "ws" || e.fault.kind === "offline")
    .map((e) => ({ episode: e, pat: pattern(e.match, null) }));
  let nextConnId = 1;
  let nextEventId = 0;
  const connectCounts = new Map<string, number>();

  const urlOf = (addr: Addr): string =>
    typeof addr === "string" ? addr : addr.url ?? addr.origin ?? "ws://unknown";

  const emit = (connId: number, url: string, kind: WsEventKind, fault: string | null, code?: number, detail?: string) => {
    options.onEvent?.({ id: nextEventId++, connId, t: now(), url: normalizeWsUrl(url), kind, fault, code, detail });
  };

  return (address: Addr, events: SocketCallbacks): SocketHandle => {
    const connId = nextConnId++;
    const url = urlOf(address);
    const epUrl = normalizeWsUrl(url);
    const nth = connectCounts.get(epUrl) ?? 0;
    connectCounts.set(epUrl, nth + 1);
    const t0 = now();
    emit(connId, url, "connect", null);

    const activeAt = (t: number) =>
      wsEpisodes.filter(({ episode, pat }) => t >= episode.start && t < episode.end && matches(pat, "GET", url));

    for (const { episode } of activeAt(t0)) {
      if (episode.fault.kind === "offline") {
        emit(connId, url, "reject", "offline", 1006, "offline (nsh-chaos)");
        setTimeout(() => {
          events.error?.(new Error("offline (nsh-chaos)"));
          events.close?.(1006, "offline (nsh-chaos)");
        }, 0);
        return { send: () => {}, close: () => {} };
      }
      if (episode.fault.kind === "ws" && episode.fault.action === "reject") {
        if (rng(hash32(options.seed, "ws-reject", episode.id, epUrl, nth)).chance(episode.p)) {
          const reason = episode.fault.reason ?? "websocket handshake rejected (nsh-chaos)";
          const code = episode.fault.code ?? 1006;
          emit(connId, url, "reject", "ws:reject", code, reason);
          setTimeout(() => {
            events.error?.(new Error(reason));
            events.close?.(code, reason);
          }, 0);
          return { send: () => {}, close: () => {} };
        }
      }
    }

    let closed = false;
    let inSeq = 0;
    let outSeq = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const clearTimers = () => {
      for (const id of timers) clearTimeout(id);
      timers.length = 0;
    };

    const isBlackholed = (t: number): boolean => {
      for (const { episode } of activeAt(t)) {
        if (episode.fault.kind === "ws" && episode.fault.action === "blackhole") {
          if (rng(hash32(options.seed, "ws-blackhole", episode.id, epUrl, connId)).chance(episode.p)) {
            return true;
          }
        }
      }
      return false;
    };

    const inner = factory(address, {
      open: () => {
        if (closed) return;
        emit(connId, url, "open", null);
        events.open?.();
        // Schedule mid-session drops for any drop/offline episodes that overlap or start after open.
        for (const { episode, pat } of wsEpisodes) {
          if (!matches(pat, "GET", url)) continue;
          if (episode.end <= now()) continue;
          const isDrop = episode.fault.kind === "offline" || (episode.fault.kind === "ws" && episode.fault.action === "drop");
          if (!isDrop) continue;
          const hit = episode.fault.kind === "offline" || rng(hash32(options.seed, "ws-drop", episode.id, epUrl, connId)).chance(episode.p);
          if (!hit) continue;
          const wait = Math.max(0, episode.start - now());
          const code = episode.fault.kind === "ws" ? episode.fault.code ?? 1006 : 1006;
          const reason = episode.fault.kind === "ws" ? episode.fault.reason ?? "connection dropped (nsh-chaos)" : "offline (nsh-chaos)";
          const fault = episode.fault.kind === "ws" ? "ws:drop" : "offline";
          timers.push(setTimeout(() => {
            if (closed) return;
            closed = true;
            clearTimers();
            emit(connId, url, "drop", fault, code, reason);
            try { inner.close(code, reason); } catch {}
            events.close?.(code, reason);
          }, wait));
        }
      },
      message: (raw: string) => {
        if (closed) return;
        const t = now();
        const seq = inSeq++;
        if (isBlackholed(t)) {
          emit(connId, url, "drop-frame", "ws:blackhole", undefined, "in:blackhole");
          return;
        }
        let data = raw;
        let delayMs = 0;
        let fault: string | null = null;
        for (const { episode } of activeAt(t)) {
          if (episode.fault.kind === "offline") {
            emit(connId, url, "drop-frame", "offline", undefined, "in:offline");
            return;
          }
          if (episode.fault.kind !== "ws" || !directionMatches(episode.fault, "in")) continue;
          const r = rng(hash32(options.seed, "ws-in", episode.id, epUrl, connId, seq));
          if (!r.chance(episode.p)) continue;
          const f = episode.fault;
          if (f.action === "drop-frame") {
            emit(connId, url, "drop-frame", "ws:drop-frame", undefined, "in");
            return;
          }
          if (f.action === "corrupt") {
            const mode = f.corruptMode ?? "truncate";
            data = corruptFrame(data, mode, r.fork("corrupt"));
            fault = `ws:corrupt:${mode}`;
            emit(connId, url, "corrupt", fault, undefined, "in");
          } else if (f.action === "delay" || f.action === "reorder") {
            const d = r.range(f.delay ?? (f.action === "reorder" ? [150, 600] : [100, 1_500]));
            delayMs += d;
            fault = fault ?? `ws:${f.action}`;
            emit(connId, url, f.action, `ws:${f.action}`, undefined, `in:+${d}ms`);
          }
        }
        const deliver = () => {
          if (closed || isBlackholed(now())) return;
          emit(connId, url, "in", fault);
          events.message?.(data);
        };
        if (delayMs > 0) timers.push(setTimeout(deliver, delayMs));
        else deliver();
      },
      close: (code, reason) => {
        if (closed) return;
        closed = true;
        clearTimers();
        emit(connId, url, "close", null, code, reason);
        events.close?.(code, reason);
      },
      error: (err) => {
        if (closed) return;
        events.error?.(err);
      },
    });

    return {
      send: (raw: string) => {
        if (closed) return;
        const t = now();
        const seq = outSeq++;
        if (isBlackholed(t)) {
          emit(connId, url, "drop-frame", "ws:blackhole", undefined, "out:blackhole");
          return;
        }
        let data = raw;
        let delayMs = 0;
        let fault: string | null = null;
        for (const { episode } of activeAt(t)) {
          if (episode.fault.kind === "offline") {
            emit(connId, url, "drop-frame", "offline", undefined, "out:offline");
            return;
          }
          if (episode.fault.kind !== "ws" || !directionMatches(episode.fault, "out")) continue;
          const r = rng(hash32(options.seed, "ws-out", episode.id, epUrl, connId, seq));
          if (!r.chance(episode.p)) continue;
          const f = episode.fault;
          if (f.action === "drop-frame") {
            emit(connId, url, "drop-frame", "ws:drop-frame", undefined, "out");
            return;
          }
          if (f.action === "corrupt") {
            const mode = f.corruptMode ?? "truncate";
            data = corruptFrame(data, mode, r.fork("corrupt"));
            fault = `ws:corrupt:${mode}`;
            emit(connId, url, "corrupt", fault, undefined, "out");
          } else if (f.action === "delay" || f.action === "reorder") {
            const d = r.range(f.delay ?? [100, 1_500]);
            delayMs += d;
            fault = fault ?? `ws:${f.action}`;
            emit(connId, url, f.action, `ws:${f.action}`, undefined, `out:+${d}ms`);
          }
        }
        const deliver = () => {
          if (closed || isBlackholed(now())) return;
          emit(connId, url, "out", fault);
          inner.send(data);
        };
        if (delayMs > 0) timers.push(setTimeout(deliver, delayMs));
        else deliver();
      },
      close: (code, reason) => {
        if (closed) return;
        closed = true;
        clearTimers();
        emit(connId, url, "close", null, code, reason);
        inner.close(code, reason);
      },
    };
  };
}
