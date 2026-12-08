#!/usr/bin/env node
// Generates THIRD_PARTY_NOTICES.md from the pinned binary recipes (apps/macos/build.sh,
// apps/macos/media-tools.sh), the pinned speech models (apps/daemon/src/core/models.ts), and the
// npm packages that end up in the bundled daemon (esbuild) and UI (Vite).
//
//   node scripts/third-party-notices.mts          write THIRD_PARTY_NOTICES.md
//   node scripts/third-party-notices.mts --check  exit 1 if THIRD_PARTY_NOTICES.md is out of date
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import { modelSpecs } from "../apps/daemon/src/core/models.ts";

const ROOT = resolve(import.meta.dirname, "..");
const OUTPUT = join(ROOT, "THIRD_PARTY_NOTICES.md");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function matchVar(text: string, name: string, file: string): string {
  const m = text.match(new RegExp(`^${name}=(?:"([^"]*)"|([^\\s#]+))`, "m"));
  const value = m?.[1] ?? m?.[2];
  if (!value) throw new Error(`could not read ${name} from ${file}`);
  return value;
}

function matchArray(text: string, name: string, file: string): string[] {
  const m = text.match(new RegExp(`^${name}=\\(([\\s\\S]*?)^\\)`, "m"));
  if (!m?.[1]) throw new Error(`could not read ${name} array from ${file}`);
  const tokens: string[] = [];
  for (const part of m[1].matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const raw = part[1] ?? part[2] ?? part[3] ?? "";
    if (!raw) continue;
    tokens.push(part[1] !== undefined ? `"${raw}"` : raw);
  }
  return tokens;
}

function readBinaries() {
  const buildSh = read("apps/macos/build.sh");
  const nodeVersion = matchVar(buildSh, "NODE_VERSION", "apps/macos/build.sh");
  const nodeSha256 = matchVar(buildSh, "NODE_SHA256", "apps/macos/build.sh");

  const mediaSh = read("apps/macos/media-tools.sh");
  const macosMin = matchVar(mediaSh, "MACOS_MIN", "apps/macos/media-tools.sh");
  const ffmpegVersion = matchVar(mediaSh, "FFMPEG_VERSION", "apps/macos/media-tools.sh");
  const ffmpegUrl = matchVar(mediaSh, "FFMPEG_URL", "apps/macos/media-tools.sh").replace("$FFMPEG_VERSION", ffmpegVersion);
  const ffmpegSha256 = matchVar(mediaSh, "FFMPEG_SHA256", "apps/macos/media-tools.sh");
  const ffmpegFlags = matchArray(mediaSh, "FFMPEG_FLAGS", "apps/macos/media-tools.sh").map((f) => f.replace("$MACOS_MIN", macosMin));

  const whisperVersion = matchVar(mediaSh, "WHISPER_VERSION", "apps/macos/media-tools.sh");
  const whisperUrl = matchVar(mediaSh, "WHISPER_URL", "apps/macos/media-tools.sh").replace("$WHISPER_VERSION", whisperVersion);
  const whisperSha256 = matchVar(mediaSh, "WHISPER_SHA256", "apps/macos/media-tools.sh");
  const whisperFlags = matchArray(mediaSh, "WHISPER_FLAGS", "apps/macos/media-tools.sh").map((f) => f.replace("$MACOS_MIN", macosMin));

  const packageSwift = read("apps/macos/Package.swift");
  const sparkleVersion = packageSwift.match(/sparkle-project\/Sparkle", exact: "([^"]+)"/)?.[1];
  if (!sparkleVersion) throw new Error("could not read Sparkle's exact version from apps/macos/Package.swift");

  return {
    node: {
      version: nodeVersion,
      url: `https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-darwin-arm64.tar.xz`,
      sha256: nodeSha256,
    },
    ffmpeg: { version: ffmpegVersion, url: ffmpegUrl, sha256: ffmpegSha256, flags: ffmpegFlags },
    whisper: { version: whisperVersion, url: whisperUrl, sha256: whisperSha256, flags: whisperFlags },
    sparkle: { version: sparkleVersion, url: `https://github.com/sparkle-project/Sparkle/releases/tag/${sparkleVersion}` },
  };
}

function pkgDirFromPath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, "/");
  const matches = normalized.match(/(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/]+)/g);
  if (!matches) return null;
  const last = matches[matches.length - 1]!;
  const idx = normalized.lastIndexOf(last);
  return resolve(ROOT, normalized.slice(0, idx + last.length));
}

function walkCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkCssFiles(full));
    else if (entry.endsWith(".css")) out.push(full);
  }
  return out;
}

function cssImportedPackages(uiSrcDir: string): Set<string> {
  const dirs = new Set<string>();
  for (const file of walkCssFiles(uiSrcDir)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/@import\s+["']([^"']+)["']/g)) {
      const spec = m[1]!;
      if (spec.startsWith(".") || spec.startsWith("/")) continue;
      const pkgName = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
      for (const base of [join(ROOT, "apps", "ui", "node_modules"), join(ROOT, "node_modules")]) {
        const candidate = join(base, pkgName);
        try {
          if (statSync(join(candidate, "package.json")).isFile()) {
            dirs.add(candidate);
            break;
          }
        } catch {
          // Try next node_modules location.
        }
      }
    }
  }
  return dirs;
}

async function collectDaemonPackages(): Promise<Set<string>> {
  const src = join(ROOT, "apps", "daemon", "src");
  // Keep these esbuild options in sync with apps/daemon/scripts/bundle.ts.
  const res = await esbuild({
    absWorkingDir: ROOT,
    entryPoints: { main: join(src, "daemon", "main.ts"), mcp: join(src, "mcp", "main.ts") },
    outdir: join(ROOT, ".tmp-notices"),
    write: false,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22.18",
    define: { TAPE_RELEASE: "true" },
    external: ["bufferutil", "utf-8-validate"],
    metafile: true,
    logLevel: "silent",
  });
  const dirs = new Set<string>();
  for (const input of Object.keys(res.metafile.inputs)) {
    const dir = pkgDirFromPath(input);
    if (dir) dirs.add(dir);
  }
  return dirs;
}

async function collectUiPackages(): Promise<Set<string>> {
  const dirs = cssImportedPackages(join(ROOT, "apps", "ui", "src"));
  const out = await viteBuild({
    root: join(ROOT, "apps", "ui"),
    logLevel: "silent",
    build: { write: false },
    plugins: [
      {
        name: "collect-bundled-packages",
        buildEnd() {
          for (const id of this.getModuleIds()) {
            const clean = id.replace(/\?.*$/, "");
            const dir = pkgDirFromPath(clean);
            if (dir) dirs.add(dir);
          }
        },
      },
    ],
  });
  const outputs = Array.isArray(out) ? out : [out];
  for (const bundle of outputs) {
    if (!("output" in bundle)) continue;
    for (const item of bundle.output) {
      if (item.type !== "asset" || !("originalFileNames" in item)) continue;
      for (const file of item.originalFileNames) {
        const resolved = resolve(ROOT, "apps", "ui", file);
        const dir = pkgDirFromPath(resolved);
        if (dir) dirs.add(dir);
      }
    }
  }
  return dirs;
}

interface PackageNotice {
  name: string;
  version: string;
  license: string;
  bundles: string[];
  url: string;
  copyright: string;
  licenseText: string;
  noticeText: string;
}

function normalizeUrl(pkg: { name: string; homepage?: string; repository?: string | { url?: string } }): string {
  const raw = pkg.homepage || (typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url) || "";
  if (!raw) return `https://www.npmjs.com/package/${pkg.name}`;
  if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(raw)) return `https://github.com/${raw}`;
  return raw
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/\.git$/, "")
    .replace(/#readme$/i, "")
    .replace(/\/$/, "");
}

function readPackageFiles(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir)
    .filter((f) => pattern.test(f) && statSync(join(dir, f)).isFile())
    .sort()
    .map((f) => readFileSync(join(dir, f), "utf8").replace(/\r\n/g, "\n").trim())
    .filter(Boolean);
}

function extractCopyright(licenseText: string, pkg: { author?: string | { name?: string } }): string {
  const lines = licenseText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^Copyright\b/.test(l) && !/^Copyright\s+(Owner|Notice|Statement|Holder)/i.test(l) && !/Copyright\s+\[yyyy\]/i.test(l));
  if (lines.length) {
    const cleaned = [...new Set(lines.map((l) => l.replace(/\s+Geist(?:Mono)?-Italic\[wght\]\.ttf:.*$/, "").trim()))];
    return cleaned.join("; ");
  }
  const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
  return author
    ? author
        .replace(/\s*<[^>]+>/g, "")
        .replace(/\s*\([^)]+\)/g, "")
        .trim()
    : "See package license";
}

function readPackageNotice(dir: string, bundles: string[]): PackageNotice {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    name: string;
    version: string;
    license?: string | { type?: string };
    homepage?: string;
    repository?: string | { url?: string };
    author?: string | { name?: string };
  };
  const license = typeof pkg.license === "string" ? pkg.license : (pkg.license?.type ?? "Unknown");
  const licenseText = readPackageFiles(dir, /^licen[sc]e(\.(md|txt))?$/i)[0] ?? "";
  if (!licenseText) {
    throw new Error(`bundled package ${pkg.name}@${pkg.version} has no LICENSE file in ${dir}`);
  }
  const noticeText = readPackageFiles(dir, /^notice([._-].+)?$/i).join("\n\n");
  return {
    name: pkg.name,
    version: pkg.version,
    license,
    bundles,
    url: normalizeUrl(pkg),
    copyright: extractCopyright(licenseText, pkg),
    licenseText,
    noticeText,
  };
}

function escapeCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function renderTable(headers: string[], rows: string[][]): string {
  const all = [headers, ...rows].map((r) => r.map(escapeCell));
  const widths = headers.map((_, i) => Math.max(3, ...all.map((r) => r[i]!.length)));
  const fmtRow = (r: string[]) => `| ${r.map((cell, i) => cell.padEnd(widths[i]!)).join(" | ")} |`;
  const sep = `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`;
  return [fmtRow(all[0]!), sep, ...all.slice(1).map(fmtRow)].join("\n");
}

function stripLeadingCopyright(text: string): string {
  const mainPart = text.split(/\n---\n/)[0]!;
  const lines = mainPart.split("\n");
  let i = 0;
  while (
    i < lines.length &&
    (lines[i]!.trim() === "" || /^(the\s+)?(mit|isc)\s+license/i.test(lines[i]!.trim()) || /^copyright\b/i.test(lines[i]!.trim()))
  ) {
    i++;
  }
  return lines.slice(i).join("\n").trim();
}

function formatCodeList(names: string[]): string {
  return names.map((n) => `\`${n}\``).join(", ");
}

function renderLicenseSections(packages: PackageNotice[]): string {
  const knownLicenses = new Set(["MIT", "ISC", "BSD-3-Clause", "Apache-2.0", "OFL-1.1"]);
  const unknown = packages.filter((p) => !knownLicenses.has(p.license));
  if (unknown.length) {
    throw new Error(
      `unexpected license(s) in bundled packages: ${unknown.map((p) => `${p.name}@${p.version} (${p.license})`).join(", ")}; add its license text to scripts/third-party-notices.mts`,
    );
  }

  const sections: string[] = [];

  const mitPkgs = packages.filter((p) => p.license === "MIT");
  if (mitPkgs.length) {
    const mitBody = stripLeadingCopyright(mitPkgs[0]!.licenseText);
    sections.push(`### MIT License

Applies to the packages marked \`MIT\` in the table above, with the copyright notices listed there.

\`\`\`text
${mitBody}
\`\`\``);
  }

  const iscPkgs = packages.filter((p) => p.license === "ISC");
  if (iscPkgs.length) {
    const iscBody = stripLeadingCopyright(iscPkgs[0]!.licenseText);
    sections.push(`### ISC License

Applies to the packages marked \`ISC\` in the table above, with the copyright notices listed there.

\`\`\`text
${iscBody}
\`\`\``);
  }

  const bsd3Pkgs = packages.filter((p) => p.license === "BSD-3-Clause");
  for (const pkg of bsd3Pkgs) {
    sections.push(`### BSD-3-Clause (\`${pkg.name}\`)

\`\`\`text
${pkg.licenseText}
\`\`\``);
  }

  const apachePkgs = packages.filter((p) => p.license === "Apache-2.0");
  if (apachePkgs.length) {
    const apacheRaw = apachePkgs[0]!.licenseText;
    const endMarker = "END OF TERMS AND CONDITIONS";
    const endIdx = apacheRaw.indexOf(endMarker);
    const apacheText = endIdx >= 0 ? apacheRaw.slice(0, endIdx + endMarker.length).trim() : apacheRaw;
    sections.push(`### Apache License 2.0

Applies to ${formatCodeList(apachePkgs.map((p) => p.name))}, with the copyright notices listed in the table above.

\`\`\`text
${apacheText}
\`\`\``);
  }

  const oflPkgs = packages.filter((p) => p.license === "OFL-1.1");
  if (oflPkgs.length) {
    const copyrights = [...new Set(oflPkgs.map((p) => p.copyright))];
    const oflBody = oflPkgs[0]!.licenseText.replace(/^Copyright[^\n]*\n+/i, "").trim();
    sections.push(`### SIL Open Font License 1.1 (${formatCodeList(oflPkgs.map((p) => p.name))})

Applies to the font files bundled from ${formatCodeList(oflPkgs.map((p) => p.name))}.

\`\`\`text
${copyrights.join("\n")}

${oflBody}
\`\`\``);
  }

  // Include any additional embedded license sections separated by `---` (such as Lucide's Feather-derived icons MIT addendum).
  for (const pkg of packages) {
    const parts = pkg.licenseText.split(/\n---\n/);
    if (parts.length > 1) {
      const extra = parts.slice(1).join("\n---\n").trim();
      if (extra) {
        sections.push(`### Additional notice for \`${pkg.name}\`

\`\`\`text
${extra}
\`\`\``);
      }
    }
  }

  // Include any NOTICE files shipped by bundled packages (Apache-2.0 §4(d), etc.).
  for (const pkg of packages) {
    if (pkg.noticeText) {
      sections.push(`### NOTICE for \`${pkg.name}\`

\`\`\`text
${pkg.noticeText}
\`\`\``);
    }
  }

  return sections.join("\n\n");
}

async function generate(): Promise<string> {
  const bins = readBinaries();
  const models = modelSpecs({});
  const whisperModel = models.find((m) => m.id === "whisper")!;
  const vadModel = models.find((m) => m.id === "vad")!;

  const [daemonDirs, uiDirs] = await Promise.all([collectDaemonPackages(), collectUiPackages()]);
  const byDir = new Map<string, string[]>();
  for (const d of daemonDirs) byDir.set(d, ["daemon"]);
  for (const d of uiDirs) byDir.set(d, [...(byDir.get(d) ?? []), "ui"]);

  const packages = [...byDir.entries()]
    .map(([dir, bundles]) => readPackageNotice(dir, bundles))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

  const binariesTable = renderTable(
    ["Component", "Version", "License", "Source"],
    [
      ["Node.js (`Helpers/node`)", bins.node.version, "MIT", bins.node.url],
      ["FFmpeg (`Helpers/ffmpeg`, `Helpers/ffprobe`)", bins.ffmpeg.version, "LGPL-2.1-or-later", bins.ffmpeg.url],
      ["whisper.cpp (`Helpers/whisper-cli`, `Helpers/whisper-server`, with ggml)", bins.whisper.version, "MIT", bins.whisper.url],
      ["Sparkle (`Frameworks/Sparkle.framework`)", bins.sparkle.version, "MIT", bins.sparkle.url],
    ],
  );

  const modelsTable = renderTable(
    ["Model", "File", "License", "Source"],
    [
      ["Whisper `large-v3-turbo`", `\`${whisperModel.file}\``, "MIT", whisperModel.url],
      ["Silero VAD `v5.1.2`", `\`${vadModel.file}\``, "MIT", vadModel.url],
    ],
  );

  const npmTable = renderTable(
    ["Package", "Version", "License", "Shipped in", "Copyright", "Source"],
    packages.map((p) => [`\`${p.name}\``, p.version, p.license, p.bundles.join(", "), p.copyright, p.url]),
  );

  const licenseSections = renderLicenseSections(packages);

  return `# Third-party notices

Tape itself is licensed under the MIT License (see [LICENSE](LICENSE)). This file lists the third-party software bundled in release builds of \`Tape.app\` and the speech models downloaded on first run.

Generated by \`npm run notices:generate\` (\`scripts/third-party-notices.mts\`). Re-run it after changing bundled binaries, pinned models, or production dependencies.

Inside a release \`Tape.app\`, this file, Tape's own license, the binary license files and the build recipe live in \`Tape.app/Contents/Resources/licenses/\`: \`THIRD_PARTY_NOTICES.md\`, \`Tape-LICENSE\`, \`node-LICENSE\`, \`ffmpeg-COPYING.LGPLv2.1\`, \`ffmpeg-LICENSE.md\`, \`ffmpeg-NOTICE.txt\`, \`whisper.cpp-LICENSE\`, \`Sparkle-LICENSE\`, and \`media-tools.sh\`.

## Bundled binaries

${binariesTable}

### Node.js ${bins.node.version}

Official \`darwin-arm64\` build from ${bins.node.url} (SHA-256 \`${bins.node.sha256}\`), licensed under the MIT License. The full license file ships at \`Contents/Resources/licenses/node-LICENSE\`.

### FFmpeg ${bins.ffmpeg.version} (\`ffmpeg\`, \`ffprobe\`)

Licensed under the GNU Lesser General Public License (LGPL) version 2.1 or later. Built unmodified from ${bins.ffmpeg.url} (SHA-256 \`${bins.ffmpeg.sha256}\`). No \`--enable-gpl\`, \`--enable-version3\`, or \`--enable-nonfree\` flags are used.

The exact source archive (\`ffmpeg-${bins.ffmpeg.version}.tar.xz\`) is attached alongside each Tape release at https://github.com/hubertbodek/tape/releases, and the exact build script ships at \`Contents/Resources/licenses/media-tools.sh\`.

Configure flags:

\`\`\`sh
./configure ${bins.ffmpeg.flags.join(" ")}
\`\`\`

FFmpeg links only macOS system libraries and frameworks (zlib, CoreFoundation, CoreVideo, CoreMedia).

This software is based in part on the work of the Independent JPEG Group.

Full license files ship at \`Contents/Resources/licenses/ffmpeg-COPYING.LGPLv2.1\`, \`Contents/Resources/licenses/ffmpeg-LICENSE.md\`, and \`Contents/Resources/licenses/ffmpeg-NOTICE.txt\`.

### whisper.cpp ${bins.whisper.version} (\`whisper-cli\`, \`whisper-server\`, with ggml)

Licensed under the MIT License. Built unmodified from ${bins.whisper.url} (SHA-256 \`${bins.whisper.sha256}\`). \`ggml\` is part of the same source tree and license.

CMake flags:

\`\`\`sh
cmake -G "Unix Makefiles" ${bins.whisper.flags.join(" ")}
\`\`\`

Additional notices for code compiled into \`whisper-cli\` and \`whisper-server\`:

- YaRN (\`ggml/src/ggml-cpu/ops.cpp\` and the embedded Metal kernel \`ggml/src/ggml-metal/kernels/rope.metal\`): MIT License, Copyright (c) 2023 Jeffrey Quesnelle and Bowen Peng.
- \`examples/miniaudio.h\`: Public Domain (Unlicense) or MIT No Attribution.
- \`examples/stb_vorbis.c\`: Public Domain (Unlicense) or MIT License.
- \`examples/server/httplib.h\` (cpp-httplib, in \`whisper-server\`): MIT License, Copyright (c) 2025 Yuji Hirose.
- \`examples/json.hpp\` (nlohmann/json, in \`whisper-server\`): MIT License, Copyright (c) 2013-2022 Niels Lohmann.

The full license, the YaRN notice and the cpp-httplib and nlohmann/json notices ship at \`Contents/Resources/licenses/whisper.cpp-LICENSE\`.

### Sparkle ${bins.sparkle.version} (\`Sparkle.framework\`)

The auto-update framework, licensed under the MIT License. The prebuilt binary release from ${bins.sparkle.url}, pinned in \`apps/macos/Package.swift\` and checked by SwiftPM against the checksum in Sparkle's package manifest. Its XPC services are left out.

Sparkle includes code under its own notices: bsdiff/bspatch (BSD-2-Clause, Copyright 2003-2005 Colin Percival), sais-lite (MIT, Copyright (c) 2008-2010 Yuta Mori), the portable Ed25519 implementation (zlib License, Copyright (c) 2015 Orson Peters) and \`SUSignatureVerifier.m\` (BSD-2-Clause, Copyright (c) 2011 Mark Hamlin).

The full license, with those notices, ships at \`Contents/Resources/licenses/Sparkle-LICENSE\`.

## Downloaded speech models

These model weights are not bundled inside \`Tape.app\`. Tape downloads them on demand to \`~/Library/Application Support/Tape/models/\` and checks each file against its pinned SHA-256 before use.

${modelsTable}

- **Whisper \`large-v3-turbo\`**: OpenAI Whisper weights (MIT License) converted to GGML format by \`whisper.cpp\`. SHA-256 \`${whisperModel.sha256}\`.
- **Silero VAD \`v5.1.2\`**: Silero Team (MIT License) converted to GGML format by \`ggml-org/whisper-vad\`. SHA-256 \`${vadModel.sha256}\`.

## Bundled npm dependencies

The table below lists every npm package bundled into the release daemon (\`daemon/main.mjs\`, \`daemon/mcp.mjs\`) and web UI (\`ui/\`). The macOS Swift app (\`apps/macos\`) links only Apple system frameworks, and the browser extension (\`apps/extension\`) has no third-party dependencies.

${npmTable}

## License texts for bundled npm dependencies

${licenseSections}
`;
}

const content = await generate();
const check = process.argv.includes("--check");
if (check) {
  let existing = "";
  try {
    existing = readFileSync(OUTPUT, "utf8");
  } catch {
    console.error("error: THIRD_PARTY_NOTICES.md does not exist; run `npm run notices:generate`.");
    process.exit(1);
  }
  if (existing !== content) {
    console.error("error: THIRD_PARTY_NOTICES.md is out of date; run `npm run notices:generate`.");
    process.exit(1);
  }
  console.log("THIRD_PARTY_NOTICES.md is up to date");
} else {
  writeFileSync(OUTPUT, content);
  console.log(`wrote ${OUTPUT}`);
}
