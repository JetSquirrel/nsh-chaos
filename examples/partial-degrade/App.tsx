// Resilient multi-dependency feed:
// - Defends against partial/empty/truncated 200 payloads (`corrupt-data`).
// - Isolates non-critical `/recommendations` from core `/feed` (`optional-outage` + `dependency-isolation`).
// - Uses timeout, single-flight, and capped exponential backoff.
import { mount, signal, Text, View } from "nsh";

type Item = { id: number; title: string };

const TIMEOUT_MS = 4_000;
const BASE_MS = 500;
const CAP_MS = 8_000;

function parseItems(raw: unknown): Item[] | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as { items?: unknown; data?: { items?: unknown } };
  const list = Array.isArray(obj.items) ? obj.items : Array.isArray(obj.data?.items) ? obj.data.items : null;
  if (!list) return null;
  return list
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((x, idx) => ({
      id: typeof x.id === "number" ? x.id : idx,
      title: typeof x.title === "string" && x.title.trim() ? x.title : "Untitled item",
    }));
}

function App() {
  const feed = signal<Item[] | null>(null);
  const recs = signal<Item[] | null>(null);
  const feedError = signal(false);
  const recsDegraded = signal(false);

  let feedBusy = false;
  let feedAttempt = 0;
  let feedTimer: ReturnType<typeof setTimeout> | null = null;
  let recsBusy = false;

  async function fetchWithTimeout(url: string): Promise<Response> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      return await fetch(url, { signal: abort.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function scheduleFeedRetry(retryAfterMs: number): void {
    feedAttempt++;
    const wait = Math.max(retryAfterMs, Math.min(CAP_MS, BASE_MS * 2 ** (feedAttempt - 1)));
    feedTimer = setTimeout(loadFeed, wait);
  }

  async function loadFeed(): Promise<void> {
    if (feedBusy) return;
    if (feedTimer !== null) clearTimeout(feedTimer);
    feedTimer = null;
    feedBusy = true;
    let retryAfterMs = 0;
    try {
      const res = await fetchWithTimeout("https://api.example.com/feed");
      if (!res.ok) {
        const ra = Number(res.headers.get("retry-after"));
        if (res.status === 429 && Number.isFinite(ra)) retryAfterMs = ra * 1000;
        throw new Error(`HTTP ${res.status}`);
      }
      const parsed = parseItems(await res.json());
      if (parsed === null) {
        // Degrade gracefully on corrupt/partial 200 payload without crashing or leaving endless loading.
        if (feed() === null) feed.set([]);
        feedError.set(false);
        scheduleFeedRetry(0);
        return;
      }
      feed.set(parsed);
      feedError.set(false);
      feedAttempt = 0;
    } catch {
      feedError.set(true);
      scheduleFeedRetry(retryAfterMs);
    } finally {
      feedBusy = false;
    }
  }

  // Optional dependency: degrades silently into a local banner without ever touching `feedError`.
  async function loadRecs(): Promise<void> {
    if (recsBusy) return;
    recsBusy = true;
    try {
      const res = await fetchWithTimeout("https://api.example.com/recommendations");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = parseItems(await res.json());
      if (parsed === null) throw new Error("partial recs");
      recs.set(parsed);
      recsDegraded.set(false);
    } catch {
      recsDegraded.set(true);
    } finally {
      recsBusy = false;
    }
  }

  const refreshAll = () => {
    loadFeed();
    loadRecs();
  };
  refreshAll();

  return (
    <View class="flex-1 p-4 gap-2 bg-background">
      <View testID="refresh" role="button" onPress={refreshAll} class="self-start rounded-md bg-primary px-3 py-2">
        <Text class="text-primary-foreground">Refresh</Text>
      </View>
      {feed() !== null ? (
        <View testID="feed" class="gap-2">
          {feed()!.length === 0 ? (
            <Text class="text-muted-foreground">No posts right now</Text>
          ) : (
            feed()!.map((item) => <Text class="text-foreground">{item.title}</Text>)
          )}
          <View testID="recs" class="gap-1">
            {recsDegraded() ? (
              <Text class="text-muted-foreground">Recommendations unavailable</Text>
            ) : (
              (recs() ?? []).map((r) => <Text class="text-muted-foreground">{r.title}</Text>)
            )}
          </View>
        </View>
      ) : feedError() ? (
        <View testID="error" class="gap-2">
          <Text class="text-foreground">Feed temporarily unavailable. Retrying…</Text>
        </View>
      ) : (
        <Text testID="loading" class="text-muted-foreground">Loading…</Text>
      )}
    </View>
  );
}

mount(App);
