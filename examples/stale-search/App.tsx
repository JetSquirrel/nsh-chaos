// Search as you type, with the classic race: every keystroke sends a request, and whichever answer arrives
// last is shown, even when it answers an older query. On a fast network the answers come back in order and
// it looks fine; with latency jitter "nsh" can end up showing the results for "ns". The invariant in
// chaos.ts catches it. The fix: drop an answer whose query is no longer the one in the box (or abort the
// older request).
import { mount, signal, Text, View } from "nsh";
import { Input } from "nsh/base";

function App() {
  const query = signal("");
  const results = signal<{ q: string; items: string[] }>({ q: "", items: [] });

  async function search(q: string): Promise<void> {
    try {
      const res = await fetch(`https://api.example.com/search?q=${encodeURIComponent(q)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { items: string[] };
      results.set({ q, items: data.items }); // the bug: no check that q is still query()
    } catch {
      // keep what is shown
    }
  }

  return (
    <View class="flex-1 p-4 gap-2 bg-background">
      <Input
        testID="search"
        placeholder="Search"
        value={query()}
        onChange={(e) => {
          query.set(e.value);
          if (e.value) search(e.value);
        }}
      />
      <Text testID="results-for" class="text-muted-foreground">{`Results for: ${results().q}`}</Text>
      {results().items.map((item) => <Text class="text-foreground">{item}</Text>)}
    </View>
  );
}

mount(App);
