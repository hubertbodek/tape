// Runs in the page's own JavaScript world at document_start, so it sees the page's fetch,
// XHR and console calls. It stays passive until relay.js says a recording is running.
(() => {
  if (window.__tapeHooked) return;
  window.__tapeHooked = true;

  const MAX_BODY = 200_000;
  const MAX_ARG = 4_000;
  let enabled = false;
  let seq = 0;

  window.addEventListener("__tape_ctl", (e) => {
    try {
      enabled = !!JSON.parse(e.detail).enabled;
    } catch {}
  });

  const emit = (event) => {
    if (!enabled) return;
    try {
      window.dispatchEvent(new CustomEvent("__tape_event", { detail: JSON.stringify(event) }));
    } catch {}
  };

  // Ask the relay for the current state, in case it initialised before this script.
  queueMicrotask(() => window.dispatchEvent(new CustomEvent("__tape_hello")));

  const textual = (mime) => !mime || /json|text|xml|javascript|graphql|x-www-form-urlencoded|html|csv|yaml/i.test(mime);

  function bodyToString(body) {
    if (body == null) return undefined;
    try {
      if (typeof body === "string") return body.slice(0, MAX_BODY);
      if (body instanceof URLSearchParams) return body.toString().slice(0, MAX_BODY);
      if (typeof FormData !== "undefined" && body instanceof FormData) {
        const parts = [];
        body.forEach((v, k) => parts.push(`${k}=${typeof v === "string" ? v : `[file ${v.name}, ${v.size} B]`}`));
        return `[form-data] ${parts.join("&")}`.slice(0, MAX_BODY);
      }
      if (typeof Blob !== "undefined" && body instanceof Blob) return `[blob ${body.type || "?"}, ${body.size} B]`;
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `[binary, ${body.byteLength} B]`;
      if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) return "[stream]";
    } catch {}
    return String(body).slice(0, MAX_BODY);
  }

  function headersToObject(h) {
    const out = {};
    try {
      new Headers(h || undefined).forEach((v, k) => (out[k] = v));
    } catch {}
    return out;
  }

  function absolute(url) {
    try {
      return new URL(url, location.href).href;
    } catch {
      return String(url);
    }
  }

  // ---------- fetch ----------
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function tapeFetch(input, init) {
      if (!enabled) return origFetch.apply(this, arguments);
      const t = Date.now();
      const t0 = performance.now();
      const requestId = `f${t}-${++seq}`;
      let method = "GET";
      let url = "";
      let requestHeaders = {};
      let requestBody;
      try {
        const req = typeof Request !== "undefined" && input instanceof Request ? input : null;
        url = absolute(req ? req.url : input instanceof URL ? input.href : String(input));
        method = String((init && init.method) || (req && req.method) || "GET").toUpperCase();
        requestHeaders = headersToObject((init && init.headers) || (req && req.headers));
        requestBody = bodyToString(init && init.body);
      } catch {}
      const promise = origFetch.apply(this, arguments);
      promise.then(
        async (res) => {
          if (!enabled) return;
          const durationMs = performance.now() - t0;
          const mimeType = res.headers.get("content-type") || "";
          let responseBody;
          let responseBodyTruncated;
          const length = Number(res.headers.get("content-length") || 0);
          if (/event-stream/i.test(mimeType)) responseBody = "[event stream, not captured]";
          else if (length > 20 * MAX_BODY) responseBody = `[${length} B, too large to capture]`;
          else if (textual(mimeType) && res.type !== "opaque") {
            try {
              const text = await res.clone().text();
              responseBody = text.slice(0, MAX_BODY);
              responseBodyTruncated = text.length > MAX_BODY || undefined;
            } catch {}
          }
          emit({
            kind: "network",
            t,
            requestId,
            method,
            url,
            resourceType: "fetch",
            status: res.status,
            statusText: res.statusText,
            durationMs,
            requestHeaders,
            requestBody,
            responseHeaders: headersToObject(res.headers),
            responseBody,
            responseBodyTruncated,
            mimeType,
          });
        },
        (err) => {
          emit({
            kind: "network",
            t,
            requestId,
            method,
            url,
            resourceType: "fetch",
            status: 0,
            durationMs: performance.now() - t0,
            error: String((err && (err.name === "AbortError" ? "aborted" : err.message)) || err),
            requestHeaders,
            requestBody,
          });
        },
      );
      return promise;
    };
  }

  // ---------- XMLHttpRequest ----------
  const XHR = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XHR) {
    const origOpen = XHR.open;
    const origSend = XHR.send;
    const origSetHeader = XHR.setRequestHeader;
    XHR.open = function (method, url) {
      this.__tape = { method: String(method || "GET").toUpperCase(), url: absolute(url), headers: {} };
      return origOpen.apply(this, arguments);
    };
    XHR.setRequestHeader = function (k, v) {
      if (this.__tape) this.__tape.headers[String(k).toLowerCase()] = String(v);
      return origSetHeader.apply(this, arguments);
    };
    XHR.send = function (body) {
      const info = enabled ? this.__tape : null;
      if (info) {
        info.t = Date.now();
        info.t0 = performance.now();
        info.body = bodyToString(body);
        const xhr = this;
        this.addEventListener(
          "loadend",
          () => {
            if (!enabled || xhr.__tape !== info) return;
            const responseHeaders = {};
            try {
              for (const line of xhr.getAllResponseHeaders().trim().split(/\r?\n/)) {
                const i = line.indexOf(":");
                if (i > 0) responseHeaders[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
              }
            } catch {}
            const mimeType = responseHeaders["content-type"] || "";
            let responseBody;
            try {
              if (xhr.responseType === "" || xhr.responseType === "text") responseBody = xhr.responseText;
              else if (xhr.responseType === "json") responseBody = JSON.stringify(xhr.response);
              else responseBody = `[${xhr.responseType} response]`;
            } catch {}
            const truncated = responseBody && responseBody.length > MAX_BODY;
            emit({
              kind: "network",
              t: info.t,
              requestId: `x${info.t}-${++seq}`,
              method: info.method,
              url: info.url,
              resourceType: "xhr",
              status: xhr.status,
              statusText: xhr.statusText,
              durationMs: performance.now() - info.t0,
              error: xhr.status === 0 ? "network error or aborted" : undefined,
              requestHeaders: info.headers,
              requestBody: info.body,
              responseHeaders,
              responseBody: responseBody && responseBody.slice(0, MAX_BODY),
              responseBodyTruncated: truncated || undefined,
              mimeType,
            });
          },
          { once: true },
        );
      }
      return origSend.apply(this, arguments);
    };
  }

  // ---------- console and uncaught errors ----------
  function describe(v, depth = 0) {
    try {
      if (v === undefined) return "undefined";
      if (v === null) return "null";
      if (typeof v === "string") return v;
      if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
      if (typeof v === "symbol") return v.toString();
      if (typeof v === "function") return `[function ${v.name || "anonymous"}]`;
      if (v instanceof Error) return `${v.name}: ${v.message}`;
      if (typeof Element !== "undefined" && v instanceof Element) {
        return `<${v.tagName.toLowerCase()}${v.id ? `#${v.id}` : ""}${v.classList.length ? `.${[...v.classList].slice(0, 3).join(".")}` : ""}>`;
      }
      if (depth > 0) return Array.isArray(v) ? `[Array(${v.length})]` : "[Object]";
      const seen = new WeakSet();
      return JSON.stringify(v, (k, val) => {
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        if (typeof val === "bigint") return `${val}n`;
        if (typeof val === "function") return `[function ${val.name || "anonymous"}]`;
        return val;
      }).slice(0, MAX_ARG);
    } catch {
      return Object.prototype.toString.call(v);
    }
  }

  for (const level of ["error", "warn", "info", "log", "debug"]) {
    const orig = console[level];
    if (typeof orig !== "function") continue;
    console[level] = function (...args) {
      if (enabled) {
        try {
          const err = args.find((a) => a instanceof Error);
          emit({
            kind: "console",
            t: Date.now(),
            level,
            origin: "console",
            message: args
              .map((a) => describe(a))
              .join(" ")
              .slice(0, 16_000),
            stack: err ? err.stack : level === "error" || level === "warn" ? new Error().stack?.split("\n").slice(2).join("\n") : undefined,
          });
        } catch {}
      }
      return orig.apply(this, args);
    };
  }

  window.addEventListener("error", (e) => {
    if (!e || !e.message) return; // resource load errors have no message; webRequest reports those
    emit({
      kind: "console",
      t: Date.now(),
      level: "error",
      origin: "exception",
      message: e.error ? describe(e.error) : e.message,
      stack: (e.error && e.error.stack) || `at ${e.filename}:${e.lineno}:${e.colno}`,
    });
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    emit({
      kind: "console",
      t: Date.now(),
      level: "error",
      origin: "exception",
      message: `Unhandled promise rejection: ${describe(r)}`,
      stack: r && r.stack,
    });
  });

  // ---------- the React component behind a click ----------
  // relay.js records clicks. Just before it does, it dispatches __tape_inspect on the clicked element, and this
  // answers synchronously with __tape_component: the components above that element and where its JSX was written.
  // Names and source locations only, never props or state. Expandos like __reactFiber$ live in this world only.
  const COMPONENT_TAGS = new Set([0, 1, 11, 14, 15]); // function, class, forwardRef, memo, simple memo
  const MAX_COMPONENTS = 5;
  const MAX_FRAMES = 6;

  function componentName(type, depth = 0) {
    try {
      if (!type || depth > 3) return "";
      if (typeof type === "function") return String(type.displayName || type.name || "");
      if (typeof type === "object")
        return String(type.displayName || componentName(type.render, depth + 1) || componentName(type.type, depth + 1) || "");
    } catch {}
    return "";
  }

  // Production bundles mangle names to one or two letters, and lowercase names are not components in JSX.
  const meaningful = (name) => /^[A-Z][\w$.]{2,}/.test(name) && name.length <= 120;

  // JSX a library wrote: a path through node_modules, or a Turbopack chunk named after one (Turbopack flattens
  // "node_modules/next/dist/…" into "node_modules_next_dist_…", and shortens long names to a hash then "_modules_…" or
  // "_next_dist_…").
  const LIBRARY_CHUNK = /\/_next\/static\/chunks\/(?:[^/]*node_modules_|[0-9a-z]{4}_modules_|[^/]*_next_dist_)/;
  const fromLibrary = (file) => /\/node_modules\//.test(file) || LIBRARY_CHUNK.test(file);

  // React names a server component's frames about://React/<environment>/<file the server ran>.
  const SERVER_FRAME = /^about:\/\/React\/[^/]*\//;

  // React 19 keeps the stack of the JSX call that created each element (_debugStack); positions are in the code the
  // browser ran. After the message and the JSX call itself (jsxDEV, createElement), the first frame outside
  // node_modules, before React's render frame, is the code that wrote the JSX. A frame in code the server ran (a server
  // component's JSX) or in eval'd code with no file (<anonymous>) is not the client's to map: it still says the JSX is
  // the app's, so the component keeps its name, but it carries no position ({ server: true }).
  function frameFromStack(stack) {
    const lines = String(stack || "")
      .split("\n")
      .slice(2, 30);
    for (const line of lines) {
      if (/react[-_]stack[-_]bottom[-_]frame/.test(line)) break;
      const m = /^\s*at (?:.*? \()?(.+?):(\d+):(\d+)\)?\s*$/.exec(line);
      if (!m || !/^[a-z][\w+.-]*:/i.test(m[1])) continue; // <anonymous>, native code
      if (SERVER_FRAME.test(m[1])) {
        if (fromLibrary(m[1].replace(SERVER_FRAME, ""))) continue;
        return { server: true };
      }
      if (fromLibrary(m[1])) continue;
      return { url: m[1], line: Number(m[2]), column: Number(m[3]) };
    }
    return null;
  }

  // Where a fiber's element was created: { file, line, column } from React 18's _debugSource (already the original
  // file), or { url, line, column } from React 19's _debugStack (mapped to the original file by the service worker).
  function locate(fiber) {
    try {
      const s = fiber._debugSource;
      if (s && typeof s.fileName === "string") {
        if (fromLibrary(s.fileName)) return null;
        return { file: s.fileName, line: Number(s.lineNumber) || undefined, column: Number(s.columnNumber) || undefined };
      }
      const stack = fiber._debugStack;
      if (stack) return frameFromStack(typeof stack === "string" ? stack : stack.stack);
    } catch {}
    return null;
  }

  // Server components (React Server Components, as in the Next.js App Router) have no fiber of their own: React lists
  // them, innermost last, in _debugInfo on the fibers of what they returned. Their name and the file of the JSX that
  // rendered them only; never their props.
  function serverComponents(fiber) {
    const names = [];
    let info;
    try {
      info = fiber._debugInfo;
    } catch {}
    if (!Array.isArray(info)) return names;
    for (let i = info.length - 1; i >= 0; i--) {
      try {
        const c = info[i];
        if (!c || typeof c.name !== "string" || typeof c.env !== "string") continue;
        const top = Array.isArray(c.stack) && Array.isArray(c.stack[0]) ? String(c.stack[0][1] || "") : "";
        if (fromLibrary(top.replace(SERVER_FRAME, ""))) continue;
        names.push(c.name);
      } catch {}
    }
    return names;
  }

  function fiberOf(el) {
    for (let node = el, i = 0; node && i < 5; node = node.parentNode, i++) {
      let keys;
      try {
        keys = Object.keys(node);
      } catch {
        return null;
      }
      const key = keys.find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
      if (key) return node[key];
    }
    return null;
  }

  function inspectComponent(el) {
    const first = fiberOf(el);
    if (!first) return null;
    // A development build gives every fiber these fields (null when unknown); a production build has neither.
    const dev = "_debugSource" in first || "_debugStack" in first;
    const names = [];
    let source = null;
    const frames = []; // nearest first: the service worker keeps the first that maps outside node_modules
    const add = (name) => meaningful(name) && names[names.length - 1] !== name && names.push(name);
    for (let fiber = first, i = 0; fiber && i < 300 && names.length < MAX_COMPONENTS; fiber = fiber.return, i++) {
      const loc = dev ? locate(fiber) : null;
      if (loc && loc.file && !source) source = loc;
      else if (loc && loc.url && frames.length < MAX_FRAMES) frames.push(loc);
      // In a development build, a component a library rendered for itself (its JSX lives in node_modules) is noise.
      if (COMPONENT_TAGS.has(fiber.tag) && (!dev || loc)) add(componentName(fiber.type));
      if (dev) for (const name of serverComponents(fiber)) if (names.length < MAX_COMPONENTS) add(name);
    }
    if (!names.length && !source && !frames.length) return null;
    const info = {};
    if (names.length) {
      info.name = names[0];
      info.stack = names.reverse();
    }
    if (source) info.source = source;
    else if (frames.length) {
      info.frames = frames;
      if (frames.some((f) => f.url.startsWith("webpack-internal:"))) info.scripts = pageScripts();
    }
    return info;
  }

  // The page's script URLs, in the order the service worker looks for a webpack-internal:/// module in them: webpack's
  // hot updates newest first (an edited module's latest copy), then the smallest first (the app's own chunks are small
  // next to a framework's multi-megabyte main chunk). Resource timing still lists hot updates webpack already removed.
  function pageScripts() {
    const sizes = new Map();
    try {
      for (const e of performance.getEntriesByType("resource"))
        if (e.initiatorType === "script") sizes.set(e.name, e.decodedBodySize || Infinity);
    } catch {}
    for (const s of document.scripts) if (s.src && !sizes.has(s.src)) sizes.set(s.src, Infinity);
    const all = [...sizes.keys()];
    const hot = all.filter((u) => /\.hot-update\.js(\?|$)/.test(u)).reverse();
    const rest = all.filter((u) => !hot.includes(u)).sort((a, b) => sizes.get(a) - sizes.get(b));
    return [...hot, ...rest].slice(0, 40);
  }

  window.addEventListener(
    "__tape_inspect",
    (e) => {
      e.stopImmediatePropagation(); // the page's own listeners never see it
      if (!enabled) return;
      let info = null;
      try {
        info = inspectComponent(e.target);
      } catch {}
      if (info) window.dispatchEvent(new CustomEvent("__tape_component", { detail: JSON.stringify(info) }));
    },
    true,
  );
})();
