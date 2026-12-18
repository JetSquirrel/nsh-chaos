// Renders an <Input> with no role (like real NSH apps) that shows what was submitted: a11y explore must find, type into and submit it.
import { mount, signal, Text, View } from "nsh";
import { Input } from "nsh/base";

function App() {
  const value = signal("");
  const submitted = signal<string | null>(null);
  return (
    <View>
      <Text testID="ready">Form</Text>
      <Input
        accessibilityLabel="Server URL"
        placeholder="Server URL"
        value={value()}
        onChange={(e) => value.set(e.value)}
        onSubmit={() => {
          submitted.set(value());
        }}
      />
      {submitted() !== null ? <Text testID="submitted">{`Submitted:${submitted()}`}</Text> : null}
    </View>
  );
}
mount(App);
