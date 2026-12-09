// Isolated-world content script: turns the page hook on and off, records clicks and typing,
// and forwards everything to the service worker in small batches. With no recording running it sends
// nothing, except the page's recent errors when the service worker asks for a screenshot.
(() => {
  // A newer copy (after the extension reloads, or when injected into an open tab) takes over;
  // the old copy's chrome.* APIs are dead, so it must stop listening.
  window.dispatchEvent(new CustomEvent("__tape_relay_takeover"));
  const ac = new AbortController();
  const opts = { signal: ac.signal };
  window.addEventListener("__tape_relay_takeover", () => ac.abort(), { once: true });

  let recording = null; // { id, startedAtMs }
  let queue = [];
  let timer = null;

  const tellHook = () => window.dispatchEvent(new CustomEvent("__tape_ctl", { detail: JSON.stringify({ enabled: !!recording }) }));

  function setRecording(r) {
    recording = r || null;
    tellHook();
  }

  chrome.storage.local
    .get("recording")
    .then(({ recording: r }) => setRecording(r))
    .catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (!ac.signal.aborted && area === "local" && changes.recording) setRecording(changes.recording.newValue);
  });
  window.addEventListener("__tape_hello", tellHook, opts);

  // A screenshot taken in Tape asks this frame for the page's recent console errors and failed requests,
  // which page-hook.js keeps in the page. Its answer comes back while the request event is dispatched.
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (ac.signal.aborted || !msg || msg.type !== "tape-snapshot") return;
    let events = [];
    const take = (e) => {
      try {
        events = JSON.parse(e.detail);
      } catch {}
    };
    window.addEventListener("__tape_snapshot", take);
    window.dispatchEvent(new CustomEvent("__tape_snapshot_req"));
    window.removeEventListener("__tape_snapshot", take);
    reply({ events: Array.isArray(events) ? events : [], url: location.href });
  });

  function push(event) {
    if (!recording) return;
    queue.push(event);
    if (queue.length >= 200) flush();
    else if (!timer) timer = setTimeout(flush, 250);
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!queue.length) return;
    const events = queue;
    queue = [];
    try {
      chrome.runtime.sendMessage({ type: "tape-events", events }).catch(() => {});
    } catch {
      // The extension was reloaded; this page's copy of the script is orphaned.
    }
  }
  window.addEventListener("pagehide", flush, opts);

  window.addEventListener(
    "__tape_event",
    (e) => {
      try {
        push(JSON.parse(e.detail));
      } catch {}
    },
    opts,
  );

  // ---------- user actions ----------
  const cssEscape = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, "\\$&"));

  function selectorFor(el) {
    if (!(el instanceof Element)) return "";
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth++) {
      const tag = node.tagName.toLowerCase();
      const testId = node.getAttribute("data-testid") || node.getAttribute("data-test") || node.getAttribute("data-cy");
      if (testId) {
        parts.unshift(`${tag}[data-testid="${testId}"]`);
        break;
      }
      if (node.id && !/\d{3,}|:/.test(node.id)) {
        parts.unshift(`${tag}#${cssEscape(node.id)}`);
        break;
      }
      let part = tag;
      const name = node.getAttribute("name");
      if (name) part += `[name="${name}"]`;
      else {
        const classes = [...node.classList].filter((c) => !/^(css|sc|jsx|_)|[0-9a-f]{5,}/i.test(c)).slice(0, 2);
        if (classes.length) part += "." + classes.map(cssEscape).join(".");
        const parent = node.parentElement;
        if (parent) {
          const same = [...parent.children].filter((c) => c.tagName === node.tagName);
          if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
        }
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(" > ");
  }

  const isSensitiveInput = (el) =>
    el instanceof HTMLInputElement &&
    (el.type === "password" || /password|one-time-code|card|cc-|cvc|cvv|csc|iban/i.test(`${el.id} ${el.name} ${el.autocomplete}`));

  function labelFor(el) {
    const target = el.closest("button, a, [role=button], [role=menuitem], [role=tab], label, summary, input, select, option") || el;
    const inputText =
      target instanceof HTMLInputElement ? (isSensitiveInput(target) ? target.placeholder : target.value || target.placeholder) : "";
    const text =
      target.getAttribute("aria-label") ||
      inputText ||
      target.innerText ||
      target.getAttribute("title") ||
      target.getAttribute("alt") ||
      "";
    return { target, text: text.replace(/\s+/g, " ").trim().slice(0, 120) };
  }

  // The page hook reads the page's React tree, which this world cannot see. Events dispatch synchronously, so its
  // answer arrives before dispatchEvent returns and the click is still recorded once, here.
  function componentFor(el) {
    let info;
    const take = (e) => {
      try {
        info = JSON.parse(e.detail);
      } catch {}
    };
    window.addEventListener("__tape_component", take, { once: true });
    try {
      el.dispatchEvent(new CustomEvent("__tape_inspect", { bubbles: true, composed: true }));
    } finally {
      window.removeEventListener("__tape_component", take);
    }
    return info && typeof info === "object" ? info : undefined;
  }

  document.addEventListener(
    "click",
    (e) => {
      if (!recording || !(e.target instanceof Element)) return;
      const { target, text } = labelFor(e.target);
      push({
        kind: "click",
        t: Date.now(),
        selector: selectorFor(target),
        text: text || undefined,
        tag: target.tagName.toLowerCase(),
        x: Math.round(e.clientX),
        y: Math.round(e.clientY),
        pageUrl: location.href,
        component: componentFor(target),
      });
    },
    { capture: true, signal: ac.signal },
  );

  document.addEventListener(
    "change",
    (e) => {
      const el = e.target;
      if (!recording || !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) return;
      let value = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? String(el.checked) : el.value;
      if (isSensitiveInput(el)) {
        value = "•".repeat(Math.min(12, value.length));
      }
      push({
        kind: "input",
        t: Date.now(),
        selector: selectorFor(el),
        value: String(value).slice(0, 2000),
        tag: el.tagName.toLowerCase(),
        pageUrl: location.href,
      });
    },
    { capture: true, signal: ac.signal },
  );
})();
