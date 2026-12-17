// Mounts 1,500 rows in one commit: from a timer at 1 s, then whenever Toggle is pressed.
import { mount, signal, Text, View } from "nsh";
function App() {
  const shown = signal(false);
  setTimeout(() => shown.set(true), 1_000);
  return (
    <View>
      <Text testID="ready">Rows</Text>
      <View testID="toggle" role="button" onPress={() => shown.update((x) => !x)}><Text>Toggle</Text></View>
      {shown() ? Array.from({ length: 1_500 }, (_, i) => <View><Text>{`row ${i}`}</Text></View>) : null}
    </View>
  );
}
mount(App);
