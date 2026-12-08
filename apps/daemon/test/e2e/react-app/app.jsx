// A small React app the extension's component capture is tested against. extension-react.e2e.test.ts bundles it
// with esbuild twice: a development build (JSX dev transform, inline source map) and a minified production build.
import { useState } from "react";
import { createRoot } from "react-dom/client";

function SaveButton({ label, token }) {
  const [saved, setSaved] = useState(false);
  return (
    <button data-testid="save" data-token-length={token.length} onClick={() => setSaved(true)}>
      {saved ? "Saved" : label}
    </button>
  );
}

function BillingCard() {
  return (
    <section>
      <h2>Billing</h2>
      <SaveButton label="Save card" token="s3cret-prop-value" />
    </section>
  );
}

function App() {
  return (
    <main>
      <BillingCard />
    </main>
  );
}

createRoot(document.getElementById("root")).render(<App />);
