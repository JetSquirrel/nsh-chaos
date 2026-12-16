// A button that crashes when pressed: tests that `explore` records the resolved selector and `failed` outcome
// before the crash, and that step-shifting runs before duration trimming during shrinking.
import { mount, Text, View } from "nsh";
function App() {
  return (
    <View>
      <View role="button" onPress={() => { throw new Error("boom on click"); }}>
        <Text>Explode</Text>
      </View>
    </View>
  );
}
mount(App);
