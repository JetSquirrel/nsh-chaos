// Changes the width of 300 rows every 50 ms: each commit lays them all out again.
import { mount, signal, Text, View } from "nsh";
function App() {
  const width = signal(100);
  setInterval(() => width.update((w) => (w === 100 ? 140 : 100)), 50);
  return (
    <View>
      <Text testID="ready">Thrashing</Text>
      {Array.from({ length: 300 }, (_, i) => <View style={{ width: width() }}><Text>{`row ${i}`}</Text></View>)}
    </View>
  );
}
mount(App);
