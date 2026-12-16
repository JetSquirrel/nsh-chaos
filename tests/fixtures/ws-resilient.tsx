// A resilient WebSocket client using `connectChaosWebSocket` (`read`/`write` API):
// - exponential backoff (300 ms * 2^attempt, capped at 5 s)
// - heartbeat ping every 2 s with a 2.5 s pong timeout to detect silent `ws:blackhole` connections
// - safe JSON parsing to survive `ws:corrupt` frames
import { cleanup, mount, signal, Text, View } from "nsh";
import { connectChaosWebSocket, type ChaosWebSocketConnection } from "nsh-chaos/ws";

function App() {
  const state = signal<"loading" | "ready" | "error">("loading");
  const count = signal(0);
  const timeouts = signal(0);
  let active: ChaosWebSocketConnection | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let attempts = 0;

  const stopHeartbeat = () => {
    if (pingTimer !== null) { clearInterval(pingTimer); pingTimer = null; }
    if (pongTimer !== null) { clearTimeout(pongTimer); pongTimer = null; }
  };

  const scheduleReconnect = () => {
    if (disposed) return;
    stopHeartbeat();
    const wait = Math.min(5_000, 300 * Math.pow(2, attempts));
    attempts++;
    state.set("error");
    retryTimer = setTimeout(() => { void loop(); }, wait);
  };

  const loop = async () => {
    if (disposed) return;
    state.set("loading");
    let conn: ChaosWebSocketConnection;
    try {
      conn = await connectChaosWebSocket("ws://api.test/ws");
    } catch {
      scheduleReconnect();
      return;
    }
    if (disposed) { await conn.close(); return; }
    active = conn;

    pingTimer = setInterval(() => {
      if (disposed || active !== conn) return;
      void conn.write(JSON.stringify({ type: "ping" })).catch(() => {});
      if (pongTimer === null) {
        pongTimer = setTimeout(() => {
          pongTimer = null;
          timeouts.set(timeouts() + 1);
          void conn.close(4000, "heartbeat timeout").catch(() => {});
        }, 2_500);
      }
    }, 2_000);

    try {
      for (;;) {
        const msg = await conn.read();
        if (msg === null || disposed) break;
        attempts = 0;
        if (pongTimer !== null) { clearTimeout(pongTimer); pongTimer = null; }
        try {
          const parsed = JSON.parse(msg) as { type?: string };
          if (parsed && (parsed.type === "hello" || parsed.type === "pong" || parsed.type === "event")) {
            count.set(count() + 1);
            state.set("ready");
          }
        } catch {
          // Ignore malformed/corrupt frames instead of crashing.
        }
      }
    } catch {
      // Abnormal drop -> reconnect with backoff.
    } finally {
      if (active === conn) active = null;
      stopHeartbeat();
    }
    scheduleReconnect();
  };

  void loop();
  cleanup(() => {
    disposed = true;
    stopHeartbeat();
    if (retryTimer !== null) clearTimeout(retryTimer);
    active?.dispose();
  });

  return (
    <View>
      {state() === "loading" ? (
        <Text testID="loading">Connecting</Text>
      ) : state() === "error" ? (
        <Text testID="error">Reconnecting</Text>
      ) : (
        <Text testID="ready">{`Frames: ${count()} Timeouts: ${timeouts()}`}</Text>
      )}
    </View>
  );
}

mount(App);
