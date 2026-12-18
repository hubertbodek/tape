// Dev-only switch between the live daemon and the fixtures in fixtures.ts. Plain chrome on purpose: it is not part
// of the design under test. The choice lives in `?data=`, so a reload or a shared URL keeps it.
import { DATASETS, type Dataset } from "./fixtures.ts";
import { datasetFromUrl } from "./data.ts";

const LABEL: Record<Dataset | "live", string> = {
  live: "Live",
  demo: "Demo data",
  worst: "Worst case",
  empty: "Empty",
  one: "One",
  huge: "1,000 rows",
  server: "Tape Server",
};

/**
 * The bar sits in the committed screenshots (e2e/viewer/visual.e2e.ts, macOS and Linux), so a dataset added later
 * shows only while it is open: `?data=server` is reached by URL.
 */
const ON_REQUEST: ReadonlySet<Dataset> = new Set(["server"]);

export function DataToggle() {
  const current = datasetFromUrl() ?? "live";
  const shown = DATASETS.filter((d) => !ON_REQUEST.has(d) || d === current);
  function pick(next: Dataset | "live") {
    const url = new URL(location.href);
    if (next === "live") url.searchParams.delete("data");
    else url.searchParams.set("data", next);
    location.assign(url);
  }
  return (
    <div
      role="radiogroup"
      aria-label="Fixture data"
      data-no-drag
      style={{
        position: "fixed",
        bottom: 12,
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 2147483647,
        display: "flex",
        gap: 2,
        padding: 2,
        maxWidth: "calc(100vw - 16px)",
        overflowX: "auto",
        borderRadius: 8,
        background: "#e5e5e5",
        boxShadow: "0 1px 3px rgb(0 0 0 / 0.25)",
        font: "500 12px/1 system-ui, sans-serif",
      }}
    >
      {(["live", ...shown] as const).map((d) => (
        <button
          key={d}
          type="button"
          role="radio"
          aria-checked={d === current}
          onClick={() => pick(d)}
          style={{
            flex: "none",
            padding: "6px 10px",
            border: 0,
            borderRadius: 6,
            cursor: "pointer",
            color: "#111",
            background: d === current ? "#fff" : "transparent",
            boxShadow: d === current ? "0 1px 2px rgb(0 0 0 / 0.15)" : "none",
          }}
        >
          {LABEL[d]}
        </button>
      ))}
    </div>
  );
}
