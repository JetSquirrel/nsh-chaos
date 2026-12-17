// Mutates state every 5 ms for its first 5 s, then goes quiet: a storm the run's mean rate hides.
import { mount, signal, Text, View } from "nsh";
function App() {
  const n = signal(0);
  const id = setInterval(() => n.update((x) => x + 1), 5);
  setTimeout(() => clearInterval(id), 5_000);
  return <View><Text testID="ready">{`tick ${n()}`}</Text></View>;
}
mount(App);
