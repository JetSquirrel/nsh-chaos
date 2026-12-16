// Polls every 2 s and shows the result: well behaved.
import { mount, signal, Text, View } from "nsh";
function App() {
  const n = signal(0);
  const poll = () => {
    fetch("https://api.test/data").then(() => n.update((x) => x + 1)).catch(() => {});
    setTimeout(poll, 2_000);
  };
  poll();
  return <View><Text testID="ready">{`polled ${n()}`}</Text></View>;
}
mount(App);
