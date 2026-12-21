// App-realm WebSocket chaos bridge (`import { createChaosWebSocket, connectChaosWebSocket, wrapWebSocket } from "nsh-chaos/ws"`).
// Talks to nsh-chaos's test-realm WsChaosHub via `fetch("http://__nsh_chaos_ws__.invalid/...")` (upstream)
// and `host.on("nsh-chaos:ws", ...)` (downstream) — requiring zero extra `capabilities.host` grants.

import { host } from "nsh";
import { WS_BRIDGE_ORIGIN, WS_HOST_EVENT, type WsBridgeDownstream } from "./ws";
export { wrapWebSocket, type SocketCallbacks, type SocketHandle, type WrapWebSocketOptions } from "./ws";

type Listener = (event: unknown) => void;

interface ClientSink {
  onOpen(): void;
  onMessage(data: string): void;
  onClose(code: number, reason: string): void;
  onError(message: string): void;
}

const sinks = new Map<number, ClientSink>();
const bufferedEvents = new Map<number, WsBridgeDownstream[]>();

// Subscribed when the module loads, outside any component: `host.on` ties a listener to the
// component rendering when it is called, and drops it when that component unmounts. A first
// socket made while a screen renders would otherwise leave every later socket deaf.
host.on<WsBridgeDownstream>(WS_HOST_EVENT, (msg) => {
  if (!msg || typeof msg.connId !== "number") return;
  const sink = sinks.get(msg.connId);
  if (!sink) {
    const q = bufferedEvents.get(msg.connId) ?? [];
    q.push(msg);
    bufferedEvents.set(msg.connId, q);
    return;
  }
  dispatchToSink(sink, msg);
});

function dispatchToSink(sink: ClientSink, msg: WsBridgeDownstream): void {
  if (msg.kind === "open") sink.onOpen();
  else if (msg.kind === "message") sink.onMessage(msg.data);
  else if (msg.kind === "close") sink.onClose(msg.code, msg.reason);
  else if (msg.kind === "error") sink.onError(msg.message);
}

function registerSink(connId: number, sink: ClientSink): void {
  sinks.set(connId, sink);
  const pending = bufferedEvents.get(connId);
  if (pending) {
    bufferedEvents.delete(connId);
    for (const msg of pending) dispatchToSink(sink, msg);
  }
}

async function bridgeCall<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${WS_BRIDGE_ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await res.json()) as T;
}

/** Standard WebSocket-compatible interface bridged to nsh-chaos's deterministic WsChaosHub. */
export interface ChaosWebSocketLike {
  readonly url: string;
  readonly readyState: number;
  onopen: ((event: { type: "open" }) => void) | null;
  onmessage: ((event: { type: "message"; data: string }) => void) | null;
  onclose: ((event: { type: "close"; code: number; reason: string; wasClean: boolean }) => void) | null;
  onerror: ((event: { type: "error"; message: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: Listener): void;
  removeEventListener(type: "open" | "message" | "close" | "error", listener: Listener): void;
}

/**
 * Opens a standard `WebSocket`-compatible connection routed through `nsh-chaos`'s virtual-clock
 * WebSocket chaos layer (`wsRoutes` + `ws` fault episodes).
 */
export function createChaosWebSocket(url: string): ChaosWebSocketLike {
  let readyState = 0; // CONNECTING
  let connId: number | null = null;
  let closedLocally = false;
  const listeners: Record<string, Set<Listener>> = {
    open: new Set(),
    message: new Set(),
    close: new Set(),
    error: new Set(),
  };

  const emit = (type: "open" | "message" | "close" | "error", event: unknown) => {
    const prop = ws[`on${type}` as "onopen" | "onmessage" | "onclose" | "onerror"] as Listener | null;
    prop?.(event);
    for (const fn of [...listeners[type]]) fn(event);
  };

  const sink: ClientSink = {
    onOpen() {
      if (readyState !== 0) return;
      readyState = 1; // OPEN
      emit("open", { type: "open" });
    },
    onMessage(data) {
      if (readyState !== 1) return;
      emit("message", { type: "message", data });
    },
    onClose(code, reason) {
      if (readyState === 3) return;
      readyState = 3; // CLOSED
      if (connId !== null) sinks.delete(connId);
      emit("close", { type: "close", code, reason, wasClean: code === 1000 });
    },
    onError(message) {
      if (readyState === 3) return; // the hub's own error + close for a rejected handshake came first
      emit("error", { type: "error", message });
    },
  };

  const ws: ChaosWebSocketLike = {
    url,
    get readyState() {
      return readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string) {
      if (readyState !== 1 || connId === null) throw new Error("ERR_SOCKET_CLOSED");
      void bridgeCall("/send", { connId, data }).catch(() => {});
    },
    close(code = 1000, reason = "") {
      if (readyState === 3) return;
      closedLocally = true;
      readyState = 3;
      const id = connId;
      if (id !== null) {
        sinks.delete(id);
        void bridgeCall("/close", { connId: id, code, reason }).catch(() => {});
      }
      emit("close", { type: "close", code, reason, wasClean: code === 1000 });
    },
    addEventListener(type, listener) {
      listeners[type]?.add(listener);
    },
    removeEventListener(type, listener) {
      listeners[type]?.delete(listener);
    },
  };

  void bridgeCall<{ connId: number; ok: boolean; error?: string }>("/connect", { url })
    .then((res) => {
      connId = res.connId;
      if (closedLocally) {
        void bridgeCall("/close", { connId, code: 1000, reason: "" }).catch(() => {});
        return;
      }
      registerSink(connId, sink);
      if (!res.ok) {
        sink.onError(res.error ?? "websocket handshake rejected");
        sink.onClose(1006, res.error ?? "websocket handshake rejected");
      }
    })
    .catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      sink.onError(msg);
      sink.onClose(1006, msg);
    });

  return ws;
}

/** NSH `websocket.connect()`-compatible connection handle bridged to nsh-chaos's WsChaosHub. */
export interface ChaosWebSocketConnection {
  write(data: string | Uint8Array): Promise<void>;
  read(): Promise<string | null>;
  close(code?: number | null, reason?: string | null): Promise<void>;
  readonly closeCode: number | null;
  readonly closeReason: string | null;
  dispose(): void;
}

/**
 * Drop-in replacement for NSH's `connect(url)` from `"websocket"`, routed through `nsh-chaos`'s
 * deterministic WebSocket chaos layer.
 */
export async function connectChaosWebSocket(url: string): Promise<ChaosWebSocketConnection> {
  const res = await bridgeCall<{ connId: number; ok: boolean; error?: string }>("/connect", { url });
  if (!res.ok) {
    throw new Error(res.error ?? "websocket handshake rejected");
  }
  const connId = res.connId;
  const queue: string[] = [];
  let waiter: { resolve: (v: string | null) => void; reject: (e: Error) => void } | null = null;
  let opened = false;
  let openResolve: (() => void) | null = null;
  let openReject: ((e: Error) => void) | null = null;
  const openPromise = new Promise<void>((resolve, reject) => {
    openResolve = resolve;
    openReject = reject;
  });

  let closed = false;
  let closeCode: number | null = null;
  let closeReason: string | null = null;
  let pendingErr: Error | null = null;

  const sink: ClientSink = {
    onOpen() {
      opened = true;
      openResolve?.();
    },
    onMessage(data) {
      if (closed) return;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve(data);
      } else {
        queue.push(data);
      }
    },
    onClose(code, reason) {
      if (closed) return;
      closed = true;
      closeCode = code;
      closeReason = reason;
      sinks.delete(connId);
      if (!opened) {
        openReject?.(new Error(reason || `websocket closed (${code})`));
      }
      if (waiter) {
        const w = waiter;
        waiter = null;
        if (code !== 1000) w.reject(new Error(reason || `ERR_SOCKET_CLOSED (${code})`));
        else w.resolve(null);
      } else if (code !== 1000) {
        pendingErr = new Error(reason || `ERR_SOCKET_CLOSED (${code})`);
      }
    },
    onError(message) {
      if (!opened) openReject?.(new Error(message));
    },
  };

  registerSink(connId, sink);
  await openPromise;

  const conn: ChaosWebSocketConnection = {
    async write(data) {
      if (closed) throw new Error("ERR_SOCKET_CLOSED");
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      await bridgeCall("/send", { connId, data: text });
    },
    read() {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (pendingErr) {
        const e = pendingErr;
        pendingErr = null;
        return Promise.reject(e);
      }
      if (closed) return Promise.resolve(null);
      return new Promise<string | null>((resolve, reject) => {
        waiter = { resolve, reject };
      });
    },
    async close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      closeCode = code ?? 1000;
      closeReason = reason ?? "";
      sinks.delete(connId);
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve(null);
      }
      await bridgeCall("/close", { connId, code: closeCode, reason: closeReason });
    },
    get closeCode() {
      return closeCode;
    },
    get closeReason() {
      return closeReason;
    },
    dispose() {
      void conn.close(1000, "");
    },
  };
  return conn;
}
