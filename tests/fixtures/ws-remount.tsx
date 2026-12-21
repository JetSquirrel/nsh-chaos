// The first socket is made while a screen renders; that screen then goes away.
// A later socket must still open: the client's event subscription can't belong to the first screen.
import { cleanup, mount, signal, Text, View } from "nsh";
import { createChaosWebSocket } from "nsh-chaos/ws";

function First(props: { onOpen: () => void }) {
  const ws = createChaosWebSocket("ws://api.test/ws");
  ws.addEventListener("open", () => props.onOpen());
  cleanup(() => ws.close());
  return <Text testID="loading">First socket</Text>;
}

function App() {
  const phase = signal<"first" | "second" | "ready">("first");
  const second = () => {
    phase.set("second");
    setTimeout(() => {
      const ws = createChaosWebSocket("ws://api.test/ws");
      ws.addEventListener("open", () => phase.set("ready"));
    }, 100);
  };
  return (
    <View>
      {phase() === "first" ? <First onOpen={second} /> : phase() === "ready" ? <Text testID="ready">Second socket open</Text> : <Text testID="loading">Second socket</Text>}
    </View>
  );
}

mount(App);
