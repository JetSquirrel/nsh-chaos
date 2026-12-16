// A naive WebSocket client that reconnects every 50 ms on close: trips `ws-reconnect-storm` and `ws-reconnect-backoff`.
import { cleanup, mount, signal, Text, View } from "nsh";
import { createChaosWebSocket, type ChaosWebSocketLike } from "nsh-chaos/ws";

function App() {
  const state = signal<"connecting" | "ready" | "error">("connecting");
  const last = signal("none");
  let ws: ChaosWebSocketLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const connect = () => {
    if (disposed) return;
    state.set("connecting");
    ws = createChaosWebSocket("ws://api.test/ws");
    ws.onopen = () => {
      state.set("ready");
    };
    ws.onmessage = (ev) => {
      last.set(ev.data);
      state.set("ready");
    };
    ws.onclose = () => {
      state.set("error");
      if (!disposed) timer = setTimeout(connect, 50);
    };
  };

  connect();
  cleanup(() => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    ws?.close();
  });

  return (
    <View>
      {state() === "connecting" ? (
        <Text testID="loading">Connecting</Text>
      ) : state() === "error" ? (
        <Text testID="error">Disconnected</Text>
      ) : (
        <Text testID="ready">{`Live: ${last()}`}</Text>
      )}
    </View>
  );
}

mount(App);
