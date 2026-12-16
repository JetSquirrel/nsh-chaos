// Mutates state every 5 ms: triggers the deterministic render-storm oracle via app.workCounts().
import { mount, signal, Text, View } from "nsh";
function App() {
  const n = signal(0);
  setInterval(() => n.update((x) => x + 1), 5);
  return <View><Text testID="ready">{`tick ${n()}`}</Text></View>;
}
mount(App);
