// Runs in the page's own JavaScript world at document_start, so it sees the page's fetch,
// XHR, EventSource, WebSocket and console calls. Until relay.js says a recording is running it
// sends nothing: it only keeps this page's last console errors and failed requests in the page's
// own memory, which a screenshot taken in Tape asks for (see "recent" below).
(() => {
  if (window.__tapeHooked) return;
  window.__tapeHooked = true;

  const MAX_BODY = 200_000;
  const MAX_ARG = 4_000;
  let enabled = false;
  // False until relay.js first says whether a recording runs. Connections a page opens at load,
  // before that answer, are watched provisionally and dropped if no recording runs.
  let known = false;
  let seq = 0;

  window.addEventListener("__tape_ctl", (e) => {
    try {
      enabled = !!JSON.parse(e.detail).enabled;
    } catch {}
    known = true;
    if (enabled) scheduleStreamFlush();
    else stopStreams();
  });

  // ---------- recent errors, for a screenshot ----------
  // A screenshot carries what the page had just logged and which requests had just failed. Nobody is
  // recording then, so the page keeps the last few itself. They leave it only when relay.js asks
  // (__tape_snapshot_req), which happens when the user takes a screenshot with this tab in front.
  const RECENT = 50;
  const RECENT_BODY = 20_000;
  const RECENT_TEXT = 16_000;
  const RECENT_WAIT_MS = 2000;
  const recentConsole = [];
  const recentFailed = [];
  const remember = (list, event) => {
    list.push(event);
    if (list.length > RECENT) list.shift();
  };
  // A fetch that resolves with status 0 has not failed: it is an opaque response (no-cors, a manual
  // redirect). A request that did fail with status 0 carries an error.
  const failedStatus = (status) => status >= 400;
  const cut = (text, max = RECENT_BODY) => (typeof text === "string" && text.length > max ? text.slice(0, max) : text);

  window.addEventListener("__tape_snapshot_req", () => {
    try {
      window.dispatchEvent(new CustomEvent("__tape_snapshot", { detail: JSON.stringify([...recentConsole, ...recentFailed]) }));
    } catch {}
  });

  const emit = (event) => {
    if (event.kind === "console" && (event.level === "error" || event.level === "warn")) {
      // An uncaught error's message and a stack have no limit of their own (Error.stackTraceLimit is the page's).
      remember(recentConsole, { ...event, message: cut(event.message, RECENT_TEXT), stack: cut(event.stack, RECENT_TEXT) });
    }
    if (event.kind === "network" && event.error !== "aborted" && (event.error !== undefined || failedStatus(event.status))) {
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

  // Outside a recording only the start of a failed response is kept, so only that much is read. The
  // rest stays where it was: a body the page does not read is not downloaded on Tape's account. A body
  // that stalls is given up on after RECENT_WAIT_MS, so the failure is kept with what had arrived.
  async function readStart(res, max) {
    if (!res.body) return { text: "" };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let stalled = false;
    const timer = setTimeout(() => {
      stalled = true;
      reader.cancel().catch(() => {});
    }, RECENT_WAIT_MS);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return { text, truncated: stalled };
        text += decoder.decode(value, { stream: true });
        if (text.length > max) {
          reader.cancel().catch(() => {});
          return { text: text.slice(0, max), truncated: true };
        }
      }
    } finally {
      clearTimeout(timer);
    }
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
      // The page gets the same Response, except for an event stream: that one it gets through a
      // pass-through stream Tape reads messages from as the page reads them.
      return promise.then(
        (res) => {
          if (!enabled && !failedStatus(res.status)) return res;
          describeRequest();
          const recorded = enabled;
          const durationMs = performance.now() - t0;
          const mimeType = res.headers.get("content-type") || "";
          const event = {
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
            mimeType,
          };
          if (/event-stream/i.test(mimeType)) {
            // Only a recording reads a stream's messages; a failed one outside a recording is kept as it is.
            const observed = enabled && res.body && res.type !== "opaque" ? observeEventStream(res, event) : null;
            if (!observed) emit({ ...event, responseBody: "[event stream, not captured]" });
            return observed || res;
          }
          const length = Number(res.headers.get("content-length") || 0);
          if (length > 20 * MAX_BODY) {
            emit({ ...event, responseBody: `[${length} B, too large to capture]` });
          } else if (textual(mimeType) && res.type !== "opaque") {
            let copy;
            try {
              copy = res.clone(); // before the page reads the body
            } catch {}
            (async () => {
              let responseBody;
              let responseBodyTruncated;
              try {
                if (recorded) {
                  const text = await copy.text();
                  responseBody = text.slice(0, MAX_BODY);
                  responseBodyTruncated = text.length > MAX_BODY || undefined;
                } else {
                  const start = await readStart(copy, RECENT_BODY);
                  responseBody = start.text;
                  responseBodyTruncated = start.truncated || undefined;
                }
              } catch {}
              emit({ ...event, responseBody, responseBodyTruncated });
            })();
          } else emit(event);
          return res;
        },
        (err) => {
          // Whatever goes wrong while describing the failure, the page gets its own rejection.
          try {
            describeRequest();
            // An abort with a reason of the page's own rejects with that reason, not with an AbortError.
            const signal = (init && init.signal) || (typeof Request !== "undefined" && input instanceof Request ? input.signal : null);
            const byPage = signal && signal.aborted && err === signal.reason && !(err && err.name === "TimeoutError");
            const aborted = byPage || (err && err.name === "AbortError");
            emit({
              kind: "network",
              t,
              requestId,
              method,
              url,
              resourceType: "fetch",
              status: 0,
              durationMs: performance.now() - t0,
              error: aborted ? "aborted" : String((err && err.message) || err),
              requestHeaders,
              requestBody,
            });
          } catch {}
          throw err;
        },
      );
    };
  }

  // ---------- Server-Sent Events and WebSockets ----------
  // Each connection opened while recording gets a tracker. Its messages go out in "stream" records
  // every STREAM_FLUSH_MS, tied to the connection's network event by requestId, so whatever arrived
  // before the recording stopped is kept. The caps match apps/daemon/src/core/stream.ts.
  const STREAM_MESSAGE_CHARS = 8 * 1024;
  const STREAM_MAX_MESSAGES = 500;
  const STREAM_MAX_BYTES = 256 * 1024;
  const STREAM_MAX_INFO = 50;
  const PAGE_MAX_BYTES = 2 * 1024 * 1024; // all connections in this page together
  const STREAM_FLUSH_MS = 250;
  const STREAM_FLUSH_COUNT = 50;
  const COUNTERS_EVERY_MS = 1000; // over its caps, a connection still reports its totals, this often
  const streams = new Set();
  let pageBytes = 0;
  let streamTimer = null;
  let unknownTimer = null;

  function newTracker(resourceType, url, requestId) {
    const tr = {
      requestId: requestId || `${resourceType === "websocket" ? "s" : "e"}${Date.now()}-${++seq}`,
      t: Date.now(),
      resourceType,
      url,
      announced: !!requestId, // fetch streams already have their network event
      pending: [],
      total: 0,
      bytes: 0,
      kept: 0,
      keptBytes: 0,
      info: 0,
      status: undefined,
      error: undefined,
      closed: undefined,
      changed: false,
      lastFlush: 0,
      done: false,
      detach: () => {},
    };
    streams.add(tr);
    if (!known && !unknownTimer) {
      // relay.js normally answers within milliseconds; without it nobody receives the messages.
      unknownTimer = setTimeout(() => {
        unknownTimer = null;
        if (!known) stopStreams();
      }, 10_000);
    }
    return tr;
  }

  /** A payload as stored: text cut at the cap, binary as its size. */
  function payload(data) {
    try {
      if (typeof data === "string") {
        return data.length > STREAM_MESSAGE_CHARS
          ? { data: data.slice(0, STREAM_MESSAGE_CHARS), size: data.length, truncated: true }
          : { data };
      }
      const size =
        typeof Blob !== "undefined" && data instanceof Blob
          ? data.size
          : data instanceof ArrayBuffer || ArrayBuffer.isView(data)
            ? data.byteLength
            : undefined;
      if (size !== undefined) return { data: `[binary, ${size} B]`, size, binary: true };
      return payload(String(data));
    } catch {
      return { data: "[unreadable]" };
    }
  }

  function note(tr, dir, p, extra) {
    if (tr.done) return;
    const size = p.size !== undefined ? p.size : p.data.length;
    tr.total++;
    tr.bytes += size;
    tr.changed = true;
    if (tr.kept < STREAM_MAX_MESSAGES && tr.keptBytes + p.data.length <= STREAM_MAX_BYTES && pageBytes + p.data.length <= PAGE_MAX_BYTES) {
      tr.kept++;
      tr.keptBytes += p.data.length;
      pageBytes += p.data.length;
      tr.pending.push({ t: Date.now(), dir, ...extra, ...p });
    } else tr.kept = STREAM_MAX_MESSAGES; // once over, only count: the kept messages stay a prefix without gaps
    if (tr.pending.length >= STREAM_FLUSH_COUNT) flushStream(tr, Date.now());
    else scheduleStreamFlush();
  }

  function lifecycle(tr, event, data) {
    if (tr.done) return;
    tr.changed = true;
    if (tr.info < STREAM_MAX_INFO) {
      tr.info++;
      tr.pending.push({ t: Date.now(), dir: "info", event, data: data || "" });
    }
    scheduleStreamFlush();
  }

  function closeTracker(tr, closed, error) {
    if (tr.done || tr.closed) return;
    tr.closed = { t: Date.now(), ...closed };
    if (error && !tr.error) tr.error = error;
    lifecycle(tr, "close", [closed.code, closed.reason].filter((v) => v !== undefined && v !== "").join(" "));
    flushStream(tr, Date.now());
  }

  function flushStream(tr, now) {
    if (!enabled || tr.done) return; // before relay.js answers, messages wait in `pending`
    if (!tr.announced) {
      tr.announced = true;
      emit({ kind: "network", t: tr.t, requestId: tr.requestId, method: "GET", url: tr.url, resourceType: tr.resourceType });
    }
    const due = tr.pending.length || tr.closed || (tr.changed && now - tr.lastFlush >= COUNTERS_EVERY_MS);
    if (due) {
      emit({
        kind: "stream",
        t: now,
        requestId: tr.requestId,
        messages: tr.pending.length ? tr.pending : undefined,
        total: tr.total,
        bytes: tr.bytes,
        status: tr.status,
        error: tr.error,
        closed: tr.closed,
      });
      tr.pending = [];
      tr.changed = false;
      tr.lastFlush = now;
    }
    if (tr.closed) {
      tr.done = true;
      tr.detach();
      streams.delete(tr);
    }
  }

  function scheduleStreamFlush() {
    if (streamTimer || !streams.size) return;
    streamTimer = setTimeout(() => {
      streamTimer = null;
      if (!enabled) return;
      const now = Date.now();
      for (const tr of [...streams]) flushStream(tr, now);
      // Totals held back by COUNTERS_EVERY_MS go out on a later tick.
      for (const tr of streams) if (tr.changed) return scheduleStreamFlush();
    }, STREAM_FLUSH_MS);
  }

  /** Recording stopped (or never ran): let go of every connection, leaving the page's objects as they were. */
  function stopStreams() {
    clearTimeout(streamTimer);
    streamTimer = null;
    for (const tr of streams) {
      tr.done = true;
      tr.pending = [];
      try {
        tr.detach();
      } catch {}
    }
    streams.clear();
    pageBytes = 0;
  }

  // Instances Tape watches, each with its tracker. The page's objects get nothing of Tape's on them:
  // the constructors are Proxies, and the methods Tape needs to see are Proxies on the prototypes.
  const watched = new WeakMap();

  /**
   * Puts a Proxy of the method `name` on `proto` that calls `before(instance, args)` for a watched
   * instance and then the method. To the page it is still the native function (name, length,
   * toString). An inherited method is looked up at call time, so a later patch of the parent
   * prototype still runs. Subclasses, per-instance overrides and the page's own patches all reach it.
   */
  function hookMethod(proto, name, before) {
    const own = Object.getOwnPropertyDescriptor(proto, name);
    const parent = Object.getPrototypeOf(proto);
    const current = own ? own.value : parent && parent[name];
    if (typeof current !== "function") return;
    const desc = own || { writable: true, enumerable: true, configurable: true };
    const value = new Proxy(current, {
      apply(target, self, args) {
        if (watched.has(self)) {
          try {
            before(self, args);
          } catch {}
        }
        return Reflect.apply(own ? target : parent[name], self, args);
      },
    });
    Object.defineProperty(proto, name, { ...desc, value });
  }

  /**
   * Replaces window[name] with a Proxy that calls `watch` on each object built while recording.
   * `new`, `extends`, `instanceof`, the statics and `obj.constructor === X` all behave as before.
   */
  function wrapConstructor(name, watch) {
    const Native = window[name];
    const wrapped = new Proxy(Native, {
      construct(target, args, newTarget) {
        const obj = Reflect.construct(target, args, newTarget);
        if (enabled || !known) {
          try {
            watch(obj);
          } catch {}
        }
        return obj;
      },
    });
    const ctor = Object.getOwnPropertyDescriptor(Native.prototype, "constructor");
    if (ctor) Object.defineProperty(Native.prototype, "constructor", { ...ctor, value: wrapped });
    window[name] = wrapped;
    return Native;
  }

  /** Adds Tape's listeners to `target`, each unable to throw into the page; `remove` takes them all off. */
  function listenAll(target, listeners) {
    const added = [];
    const listen = (type, fn) => {
      const safe = (e) => {
        try {
          fn(e);
        } catch {}
      };
      EventTarget.prototype.addEventListener.call(target, type, safe);
      added.push([type, safe]);
    };
    for (const [type, fn] of listeners) listen(type, fn);
    return {
      listen,
      remove: () => {
        for (const [type, fn] of added) EventTarget.prototype.removeEventListener.call(target, type, fn);
      },
    };
  }

  // A minimal text/event-stream parser (https://html.spec.whatwg.org/#event-stream-interpretation).
  function sseParser(dispatch) {
    let buf = "";
    let skipping = false; // inside a line longer than any message Tape keeps
    let data = [];
    let dataChars = 0;
    let event = "";
    let id = "";
    const line = (l) => {
      if (l === "") {
        if (data.length) {
          const text = data.join("\n");
          dispatch(payload(text), { event: event || "message", id: id || undefined }, dataChars - 1);
        }
        data = [];
        dataChars = 0;
        event = "";
        return;
      }
      if (l[0] === ":") return;
      const i = l.indexOf(":");
      const field = i < 0 ? l : l.slice(0, i);
      let value = i < 0 ? "" : l.slice(i + 1);
      if (value[0] === " ") value = value.slice(1);
      if (field === "data") {
        dataChars += value.length + 1;
        if (dataChars <= STREAM_MESSAGE_CHARS + 1) data.push(value);
        else if (!data.length) data.push(value.slice(0, STREAM_MESSAGE_CHARS + 1));
      } else if (field === "event") event = value.slice(0, 100);
      else if (field === "id" && !value.includes("\0")) id = value.slice(0, 200);
    };
    return {
      push(text) {
        buf += text;
        for (;;) {
          const m = /\r\n|\r|\n/.exec(buf);
          if (!m) break;
          if (m[0] === "\r" && m.index === buf.length - 1) break; // maybe the first half of \r\n
          const l = buf.slice(0, m.index);
          buf = buf.slice(m.index + m[0].length);
          if (skipping) skipping = false;
          else line(l);
        }
        if (buf.length > 4 * STREAM_MESSAGE_CHARS) {
          // One endless line: keep its start, skip the rest up to the next line break.
          if (!skipping) line(buf.slice(0, STREAM_MESSAGE_CHARS + 1));
          skipping = true;
          buf = "";
        }
      },
    };
  }

  /** A Response like `res` whose body passes through a TransformStream that reads SSE messages, or null. */
  function observeEventStream(res, event) {
    let wrapped;
    const ts = new TransformStream({
      transform(chunk, ctrl) {
        ctrl.enqueue(chunk); // first: the page's read never waits on Tape
        if (tr.done) return;
        try {
          parser.push(decoder.decode(chunk, { stream: true }));
        } catch {}
      },
    });
    try {
      wrapped = new Response(ts.readable, { status: res.status, statusText: res.statusText, headers: res.headers });
      // What a fetched response reports itself, headers included: that object is immutable, a built one is not.
      for (const k of ["url", "redirected", "type", "headers"]) Object.defineProperty(wrapped, k, { value: res[k], configurable: true });
    } catch {
      return null;
    }
    emit(event);
    const tr = newTracker("fetch", event.url, event.requestId);
    tr.status = res.status;
    const decoder = new TextDecoder();
    const parser = sseParser((p, extra, chars) =>
      note(tr, "in", chars > p.data.length ? { ...p, size: chars, truncated: true } : p, extra),
    );
    // pipeTo carries the page's cancel or abort back to the network, as if the page read `res` itself.
    res.body.pipeTo(ts.writable).then(
      () => closeTracker(tr, {}),
      (err) => {
        const aborted = err && err.name === "AbortError";
        closeTracker(tr, { reason: aborted ? "aborted" : "cancelled" }, err instanceof TypeError ? String(err.message || err) : undefined);
      },
    );
    return wrapped;
  }

  if (window.EventSource) {
    const BUILTIN = new Set(["open", "error", "message"]);
    const Native = wrapConstructor("EventSource", (es) => {
      const tr = newTracker("eventsource", es.url);
      const events = listenAll(es, [
        [
          "open",
          () => {
            tr.status = 200; // an EventSource opens only on a 200 text/event-stream response
            tr.error = undefined;
            lifecycle(tr, "open");
          },
        ],
        [
          "error",
          () => {
            if (es.readyState === 2) closeTracker(tr, {}, tr.status ? "stream closed by an error" : "connection failed");
            else lifecycle(tr, "error", "reconnecting");
          },
        ],
      ]);
      // Named events reach only listeners for their name, so Tape listens to each name the page does.
      const tapped = new Set();
      const tap = (type) => {
        if (tapped.has(type)) return;
        tapped.add(type);
        events.listen(type, (e) => note(tr, "in", payload(e.data), { event: type, id: e.lastEventId || undefined }));
      };
      tap("message");
      watched.set(es, { tr, tap });
      tr.detach = () => {
        watched.delete(es);
        events.remove();
      };
    });
    hookMethod(Native.prototype, "addEventListener", (es, [type]) => {
      if (typeof type === "string" && !BUILTIN.has(type)) watched.get(es).tap(type);
    });
    hookMethod(Native.prototype, "close", (es) => closeTracker(watched.get(es).tr, { reason: "closed by the page" }));
  }

  if (window.WebSocket) {
    const Native = wrapConstructor("WebSocket", (ws) => {
      const tr = newTracker("websocket", ws.url);
      const events = listenAll(ws, [
        [
          "open",
          () => {
            tr.status = 101;
            lifecycle(tr, "open", ws.protocol ? `protocol ${ws.protocol}` : "");
          },
        ],
        ["message", (e) => note(tr, "in", payload(e.data))],
        [
          "error",
          () => {
            tr.error = tr.status ? "WebSocket error" : "connection failed";
            lifecycle(tr, "error");
          },
        ],
        ["close", (e) => closeTracker(tr, { code: e.code, reason: e.reason || undefined })],
      ]);
      watched.set(ws, { tr });
      tr.detach = () => {
        watched.delete(ws);
        events.remove();
      };
    });
    hookMethod(Native.prototype, "send", (ws, [data]) => {
      if (ws.readyState === 1) note(watched.get(ws).tr, "out", payload(data));
    });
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
        // A request the page itself aborted has not failed.
        let aborted = false;
        const onAbort = () => (aborted = true);
        this.addEventListener("abort", onAbort);
        this.addEventListener(
          "loadend",
          () => {
            xhr.removeEventListener("abort", onAbort);
            const failed = xhr.status === 0 ? !aborted : failedStatus(xhr.status);
            if (xhr.__tape !== info || (!enabled && !failed)) return;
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
              error: xhr.status === 0 ? (aborted ? "aborted" : "network error or aborted") : undefined,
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

  // Outside a recording this runs on every page at every warning, so it must cost little and run none of
  // the page's code: JSON.stringify calls getters and toJSON, and serializes a whole store to keep 4,000
  // characters of it. This reads an object's own data properties only, the first few, one level deep.
  // (A Proxy's ownKeys and getOwnPropertyDescriptor traps still run; nothing can read a Proxy without them.)
  const PREVIEW_KEYS = 20;
  const PREVIEW_TEXT = 200;
  // The built-in getters, so a subclass's own `size`, `length` or Symbol.toStringTag is not what runs.
  const builtin = (proto, key) => Object.getOwnPropertyDescriptor(proto, key).get;
  const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
  const typedName = builtin(typedArray, Symbol.toStringTag);
  const typedLength = builtin(typedArray, "length");
  const bufferLength = builtin(ArrayBuffer.prototype, "byteLength");
  const mapSize = builtin(Map.prototype, "size");
  const setSize = builtin(Set.prototype, "size");
  function previewValue(v) {
    if (typeof v === "string") return JSON.stringify(v.length > PREVIEW_TEXT ? `${v.slice(0, PREVIEW_TEXT)}…` : v);
    if (typeof v === "object" && v !== null) return Array.isArray(v) ? `[Array(${v.length})]` : "[Object]";
    return describe(v, 1);
  }
  function preview(v) {
    if (typeof v !== "object" || v === null) return describe(v, 1);
    try {
      if (v instanceof Error || (typeof Element !== "undefined" && v instanceof Element)) return describe(v, 1);
      // Their size, not their contents: Object.keys on a typed array makes a string of every index.
      if (ArrayBuffer.isView(v)) return typedName.call(v) ? `[${typedName.call(v)}(${typedLength.call(v)})]` : "[DataView]";
      if (v instanceof ArrayBuffer) return `[ArrayBuffer(${bufferLength.call(v)})]`;
      if (v instanceof Map) return `[Map(${mapSize.call(v)})]`;
      if (v instanceof Set) return `[Set(${setSize.call(v)})]`;
      const isArray = Array.isArray(v);
      const keys = isArray ? null : Object.keys(v);
      const count = isArray ? v.length : keys.length;
      const parts = [];
      for (let i = 0; i < count && i < PREVIEW_KEYS; i++) {
        const key = isArray ? i : keys[i];
        const own = Object.getOwnPropertyDescriptor(v, key);
        const value = !own ? "undefined" : "value" in own ? previewValue(own.value) : "[getter]";
        parts.push(isArray ? value : `${JSON.stringify(key)}:${value}`);
      }
      if (count > PREVIEW_KEYS) parts.push("…");
      return isArray ? `[${parts.join(",")}]` : `{${parts.join(",")}}`;
    } catch {
      return "[Object]";
    }
  }
  const show = (v) => (enabled ? describe(v) : preview(v));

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
              .map((a) => show(a))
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
      message: e.error ? show(e.error) : e.message,
      // Outside a recording only an Error's stack is read: on another object it may be a getter of the page's.
      stack: ((enabled || e.error instanceof Error) && e.error && e.error.stack) || `at ${e.filename}:${e.lineno}:${e.colno}`,
    });
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    emit({
      kind: "console",
      t: Date.now(),
      level: "error",
      origin: "exception",
      message: `Unhandled promise rejection: ${show(r)}`,
      // Outside a recording only an Error's stack is read: on another object it may be a getter of the page's.
      stack: enabled || r instanceof Error ? r && r.stack : undefined,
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
