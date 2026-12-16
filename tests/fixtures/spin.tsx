// Blocks the event loop a second after it opens: the engine's 2 s JS budget interrupts it.
import { mount, Text, View } from "nsh";
function App() {
  setTimeout(() => {
    for (;;) {}
  }, 1_000);
  return <View><Text>Spin soon</Text></View>;
}
mount(App);
