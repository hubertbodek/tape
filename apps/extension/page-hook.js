// Runs in the page's own JavaScript world at document_start, so it sees the page's fetch,
// XHR and console calls. Until relay.js says a recording is running it sends nothing: it only keeps
// this page's last console errors and failed requests in the page's own memory, which a screenshot
// taken in Tape asks for (see "recent" below).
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

  // ---------- recent errors, for a screenshot ----------
  // A screenshot carries what the page had just logged and which requests had just failed. Nobody is
  // recording then, so the page keeps the last few itself. They leave it only when relay.js asks
  // (__tape_snapshot_req), which happens when the user takes a screenshot with this tab in front.
  const RECENT = 50;
  const RECENT_BODY = 20_000;
  const recentConsole = [];
  const recentFailed = [];
  const remember = (list, event) => {
    list.push(event);
    if (list.length > RECENT) list.shift();
  };
  const failedStatus = (status) => status === 0 || status >= 400;
  const cut = (text) => (typeof text === "string" && text.length > RECENT_BODY ? text.slice(0, RECENT_BODY) : text);

  window.addEventListener("__tape_snapshot_req", () => {
    try {
      window.dispatchEvent(new CustomEvent("__tape_snapshot", { detail: JSON.stringify([...recentConsole, ...recentFailed]) }));
    } catch {}
  });

  const emit = (event) => {
    if (event.kind === "console" && (event.level === "error" || event.level === "warn")) remember(recentConsole, event);
    else if (event.kind === "network" && event.error !== "aborted" && (event.error !== undefined || failedStatus(event.status))) {
      const truncated = (event.responseBody || "").length > RECENT_BODY || event.responseBodyTruncated;
      remember(recentFailed, {
        ...event,
        requestBody: cut(event.requestBody),
        responseBody: cut(event.responseBody),
        responseBodyTruncated: truncated || undefined,
      });
    }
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
      const t = Date.now();
      const t0 = performance.now();
      const requestId = `f${t}-${++seq}`;
      let method = "GET";
      let url = "";
      let requestHeaders = {};
      let requestBody;
      let described = false;
      // While recording, read the request before it is sent. Otherwise only once it has failed.
      const describeRequest = () => {
        if (described) return;
        described = true;
        try {
          const req = typeof Request !== "undefined" && input instanceof Request ? input : null;
          url = absolute(req ? req.url : input instanceof URL ? input.href : String(input));
          method = String((init && init.method) || (req && req.method) || "GET").toUpperCase();
          requestHeaders = headersToObject((init && init.headers) || (req && req.headers));
          requestBody = bodyToString(init && init.body);
        } catch {}
      };
      if (enabled) describeRequest();
      const promise = origFetch.apply(this, arguments);
      promise.then(
        async (res) => {
          if (!enabled && !failedStatus(res.status)) return;
          describeRequest();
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
          describeRequest();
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
      const info = this.__tape;
      if (info) {
        info.t = Date.now();
        info.t0 = performance.now();
        // While recording, read the body before it is sent. Otherwise only once the request has failed.
        const recorded = enabled;
        info.body = recorded ? bodyToString(body) : undefined;
        const xhr = this;
        this.addEventListener(
          "loadend",
          () => {
            if (xhr.__tape !== info || (!enabled && !failedStatus(xhr.status))) return;
            if (!recorded) info.body = bodyToString(body);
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
    const kept = level === "error" || level === "warn";
    console[level] = function (...args) {
      if (enabled || kept) {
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
})();
