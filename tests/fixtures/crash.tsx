// Throws from a timer a second after it opens.
import { mount, Text, View } from "nsh";
function App() {
  setTimeout(() => {
    throw new Error("boom");
  }, 1_000);
  return <View><Text>Crash soon</Text></View>;
}
mount(App);
