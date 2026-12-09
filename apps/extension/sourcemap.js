// Maps a position in a script the browser ran back to the file it was written in, the way DevTools does: fetch the
// script, follow its sourceMappingURL, decode the mappings. The service worker uses it for the React 19 source of a
// click, whose stack names transformed dev-server code (Vite, webpack, Turbopack). Loaded with importScripts.
(() => {
  const MAX_SCRIPT = 20 * 1024 * 1024;
  const MAX_MAPS = 30;
  const maps = new Map(); // script URL -> Promise<SourceMap | null>

  const B64 = new Map([..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].map((c, i) => [c, i]));

  /** Decodes a "mappings" string into, per generated line, [generatedColumn, source, line, column] segments. */
  function decodeMappings(mappings) {
    const lines = [];
    let segments = [];
    let col = 0;
    let src = 0;
    let line = 0;
    let srcCol = 0;
    let fields = [];
    let value = 0;
    let shift = 0;
    const endSegment = () => {
      if (fields.length) {
        col += fields[0];
        if (fields.length >= 4) {
          src += fields[1];
          line += fields[2];
          srcCol += fields[3];
          segments.push([col, src, line, srcCol]);
        }
      }
      fields = [];
    };
    for (let i = 0; i <= mappings.length; i++) {
      const c = mappings[i];
      if (c === undefined || c === ";") {
        endSegment();
        lines.push(segments);
        segments = [];
        col = 0;
      } else if (c === ",") {
        endSegment();
      } else {
        const digit = B64.get(c);
        if (digit === undefined) return lines;
        value += (digit & 31) << shift;
        if (digit & 32) shift += 5;
        else {
          fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
          value = 0;
          shift = 0;
        }
      }
    }
    return lines;
  }

  function parseMap(json, mapUrl) {
    if (!json || typeof json !== "object") return null;
    if (Array.isArray(json.sections)) {
      return {
        sections: json.sections
          .filter((s) => s && s.offset && s.map)
          .map((s) => ({ line: s.offset.line, column: s.offset.column, map: parseMap(s.map, mapUrl) })),
      };
    }
    if (typeof json.mappings !== "string" || !Array.isArray(json.sources)) return null;
    const root = typeof json.sourceRoot === "string" && json.sourceRoot ? json.sourceRoot.replace(/\/?$/, "/") : "";
    return {
      sources: json.sources.map((s) => {
        const path = root + String(s ?? "");
        // An absolute path in a map with no web address (a webpack eval module) is a file on disk.
        if (path.startsWith("/") && !/^(https?|file):/.test(mapUrl)) return path;
        try {
          return new URL(path, mapUrl).href;
        } catch {
          return path;
        }
      }),
      lines: decodeMappings(json.mappings),
    };
  }

  /** Original position for a 0-based generated line and column, or null. */
  function lookup(map, line, column) {
    if (!map) return null;
    if (map.sections) {
      let section = null;
      for (const s of map.sections) {
        if (s.line < line || (s.line === line && s.column <= column)) section = s;
        else break;
      }
      if (!section) return null;
      return lookup(section.map, line - section.line, line === section.line ? column - section.column : column);
    }
    const segments = map.lines[line];
    if (!segments || !segments.length) return null;
    let hit = null;
    for (const seg of segments) {
      if (seg[0] > column) break;
      hit = seg;
    }
    hit = hit || segments[0];
    const source = map.sources[hit[1]];
    return source === undefined ? null : { url: source, line: hit[2] + 1, column: hit[3] + 1 };
  }

  function decodeDataUrl(url) {
    const comma = url.indexOf(",");
    if (comma < 0) return null;
    const meta = url.slice(5, comma);
    const data = url.slice(comma + 1);
    if (!/;base64$/i.test(meta)) return decodeURIComponent(data);
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  async function text(url) {
    const res = await fetch(url, { credentials: "omit", redirect: "error" });
    if (!res.ok) return null;
    if (Number(res.headers.get("content-length") || 0) > MAX_SCRIPT) return null;
    const body = await res.text();
    return body.length > MAX_SCRIPT ? null : body;
  }

  async function loadMap(scriptUrl) {
    const script = await text(scriptUrl);
    if (!script) return null;
    let ref = null;
    const re = /\/\/[#@] ?sourceMappingURL=([^\s'"]+)/g;
    for (let m; (m = re.exec(script));) ref = m[1];
    if (!ref) return null;
    if (ref.startsWith("data:")) return parseMap(JSON.parse(decodeDataUrl(ref) ?? "null"), scriptUrl);
    const mapUrl = new URL(ref, scriptUrl);
    if (mapUrl.origin !== new URL(scriptUrl).origin) return null;
    const json = await text(mapUrl.href);
    return json ? parseMap(JSON.parse(json), mapUrl.href) : null;
  }

  function mapFor(scriptUrl) {
    let p = maps.get(scriptUrl);
    if (!p) {
      p = loadMap(scriptUrl).catch(() => null);
      maps.set(scriptUrl, p);
      if (maps.size > MAX_MAPS) maps.delete(maps.keys().next().value);
    }
    return p;
  }

  /** A file name an agent can find in the project: dev-server URLs and bundler schemes become project paths. */
  function displayPath(url) {
    const raw = String(url);
    let u = null;
    try {
      u = new URL(raw);
    } catch {}
    const decode = (s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    };
    if (u && u.protocol === "file:") return decode(u.pathname);
    if (u && (u.protocol === "http:" || u.protocol === "https:")) {
      const path = decode(u.pathname);
      // Vite serves files outside its root as /@fs/<absolute path>; the rest is relative to the project.
      return path.startsWith("/@fs/") ? path.slice(4) : path.replace(/^\/+/, "") || raw;
    }
    const path = decode(raw.replace(/[?#].*$/, ""))
      .replace(/^webpack-internal:\/\/\/(\([^)]*\)\/)?/, "")
      .replace(/^webpack:\/\/[^/]*\//, "")
      .replace(/^turbopack:\/\/\/?(\[project\]\/)?/, "")
      .replace(/^\.\//, "");
    return path || raw;
  }

  // webpack's eval dev builds (Next.js with --webpack, and webpack's eval-source-map elsewhere) run each module as a
  // string named webpack-internal:///<module>, so there is no script of that name to fetch. Each string ends with its
  // own inline map followed by that name; find the module in the page's scripts, newest first, so a hot update's
  // copy of a module wins over the chunk it replaced.
  const EVAL_MODULE =
    /sourceMappingURL=data:application\/json;[^,]{0,40}base64,([A-Za-z0-9+/=]+)(?:\\[rn]|\s){1,4}\/\/# sourceURL=(webpack-internal:\/\/\/[^"'\\\s]+)/g;
  const evalIndexes = new Map(); // script URL -> Promise<Map<module URL, base64 map>>
  const evalMaps = new Map(); // module URL + script URL -> parsed map

  function evalIndex(scriptUrl) {
    let p = evalIndexes.get(scriptUrl);
    if (!p) {
      p = text(scriptUrl)
        .then((script) => {
          const index = new Map();
          if (script) for (const m of script.matchAll(EVAL_MODULE)) index.set(m[2], m[1]);
          return index;
        })
        .catch(() => new Map());
      evalIndexes.set(scriptUrl, p);
      if (evalIndexes.size > MAX_MAPS) evalIndexes.delete(evalIndexes.keys().next().value);
    }
    return p;
  }

  async function evalModuleMap(moduleUrl, scripts) {
    for (const scriptUrl of scripts) {
      const base64 = (await evalIndex(scriptUrl)).get(moduleUrl);
      if (!base64) continue;
      const key = `${moduleUrl} ${scriptUrl}`;
      if (!evalMaps.has(key)) {
        evalMaps.set(key, parseMap(JSON.parse(decodeDataUrl(`data:;base64,${base64}`) ?? "null"), moduleUrl));
        if (evalMaps.size > MAX_MAPS) evalMaps.delete(evalMaps.keys().next().value);
      }
      return evalMaps.get(key);
    }
    return null;
  }

  /**
   * The original { file, line, column } of a { url, line, column } stack frame (1-based). Only scripts from `origin`,
   * the page's own, are fetched: the page could load those itself, so this reads nothing the page could not.
   * `scripts` lists the page's script URLs, newest first, where a webpack-internal:/// frame's module is looked for.
   */
  async function resolveFrame(frame, origin, scripts = []) {
    const fallback = { file: displayPath(frame.url), line: frame.line, column: frame.column };
    if (String(frame.url).startsWith("webpack-internal:///")) {
      const own = scripts.filter((u) => {
        try {
          return !!origin && new URL(u).origin === origin && /^https?:/.test(u);
        } catch {
          return false;
        }
      });
      const hit = lookup(await evalModuleMap(frame.url, own), frame.line - 1, frame.column - 1);
      return hit ? { file: displayPath(hit.url), line: hit.line, column: hit.column } : fallback;
    }
    let url;
    try {
      url = new URL(frame.url);
    } catch {
      return fallback;
    }
    if (!origin || url.origin !== origin || (url.protocol !== "http:" && url.protocol !== "https:")) return fallback;
    const map = await mapFor(url.href);
    const hit = lookup(map, frame.line - 1, frame.column - 1);
    return hit ? { file: displayPath(hit.url), line: hit.line, column: hit.column } : fallback;
  }

  globalThis.tapeSourceMap = { resolveFrame, displayPath, decodeMappings, parseMap, lookup };
})();
