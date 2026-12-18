// A counter: each press commits once, so many presses in one step all commit in that step's tick.
import { mount, signal, Text, View } from "nsh";

function App() {
  const n = signal(0);
  return (
    <View>
      <Text testID="ready">{`${n()} presses`}</Text>
      <View testID="add" role="button" onPress={() => n.update((x) => x + 1)}><Text>Add</Text></View>
    </View>
  );
}
mount(App);
