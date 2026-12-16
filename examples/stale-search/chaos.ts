// What nsh-chaos.toml cannot say: a route that answers from the request, and an invariant of this app.
// (`import type` is erased when bundled, so this works without `nsh add nsh-chaos`; add it for editor types.)
import type { ChaosConfig, InvariantContext } from "nsh-chaos";

/** The query a "Results for: …" line shows, or null when none is on screen. */
function shownQuery(texts: string[]): string | null {
  const line = texts.find((t) => t.startsWith("Results for: "));
  return line === undefined ? null : line.slice("Results for: ".length);
}

const config: Partial<ChaosConfig> = {
  routes: {
    "GET https://api.example.com/search?q=*": (req) => {
      const q = decodeURIComponent(req.url.split("?q=")[1] ?? "");
      return { body: { items: [`${q}: first hit`, `${q}: second hit`] } };
    },
  },
  invariants: [
    {
      // Once every request has been answered, the results on screen are those of the query in the box.
      name: "results-match-query",
      check: ({ app, now, requests }: InvariantContext) => {
        const typed = app.value("id:search") ?? "";
        if (typed === "" || requests.length === 0) return;
        if (requests.some((r) => r.end === null || r.end > now)) return; // still loading: anything goes
        const shown = shownQuery(app.texts());
        if (shown !== null && shown !== typed) return `the box says "${typed}" but the results are for "${shown}"`;
      },
    },
  ],
};

export default config;
