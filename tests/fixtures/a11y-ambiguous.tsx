// Two buttons sharing the same label: tests that `explore` disambiguates via `>> nth=k` instead of failing
// with ERR_NSH_TEST_AMBIGUOUS.
import { mount, signal, Text, View } from "nsh";
function App() {
  const opened = signal(false);
  return (
    <View>
      {opened() ? (
        <Text testID="ready">Opened</Text>
      ) : (
        <View>
          <View role="button" onPress={() => opened.set(true)}><Text>Open</Text></View>
          <View role="button" onPress={() => opened.set(true)}><Text>Open</Text></View>
        </View>
      )}
    </View>
  );
}
mount(App);
