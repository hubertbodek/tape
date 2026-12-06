#!/usr/bin/env node
// Writes the Sparkle appcast for one release (apps/macos/RELEASE.md → Updates). The release workflow
// signs the DMG with Sparkle's sign_update and attaches the appcast to the draft release. The app
// reads it from releases/latest/download/appcast.xml, which serves only a published release, so a
// draft is never announced.
//
//   node scripts/appcast.mts <dmg> <Info.plist> <notes.md> <edSignature> <owner/repo>
//
// Info.plist is the app's inside the DMG. The script fails unless the signature verifies against its
// SUPublicEDKey (what the installed app checks), so a wrong secret never reaches a release. The item
// asks for arm64: the app ships arm64 Node.
import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

const [dmg, plist, notesFile, signature, repo] = process.argv.slice(2);
if (!dmg || !plist || !notesFile || !signature || !repo) {
  console.error("usage: appcast.mts <dmg> <Info.plist> <notes.md> <edSignature> <owner/repo>");
  process.exit(2);
}
const fail = (msg: string): never => {
  console.error(`appcast: ${msg}`);
  process.exit(1);
};

const info = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" })) as Record<string, string>;
const version = info.CFBundleShortVersionString ?? fail("Info.plist has no CFBundleShortVersionString");
// Sparkle compares CFBundleVersion; build.sh writes the version into both.
if (info.CFBundleVersion !== version) fail(`CFBundleVersion ${info.CFBundleVersion} is not ${version}`);
const publicKey = Buffer.from(info.SUPublicEDKey ?? fail("Info.plist has no SUPublicEDKey"), "base64");
if (publicKey.length !== 32) fail("SUPublicEDKey is not a 32-byte Ed25519 key");
if (basename(dmg) !== `Tape-${version}.dmg`) fail(`${basename(dmg)} is not Tape-${version}.dmg`);

const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey.toString("base64url") }, format: "jwk" });
if (!verify(null, readFileSync(dmg), key, Buffer.from(signature, "base64")))
  fail("the EdDSA signature does not verify against the app's SUPublicEDKey (secret TAPE_SPARKLE_ED_KEY)");

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const cdata = (s: string) => `<![CDATA[${s.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
// RFC 822 with a numeric zone, the format Sparkle parses.
const pubDate = new Date().toUTCString().replace("GMT", "+0000");
const tag = `v${version}`;
const base = `https://github.com/${repo}/releases`;

process.stdout.write(`<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Tape</title>
    <link>${xml(base)}</link>
    <item>
      <title>Tape ${xml(version)}</title>
      <pubDate>${pubDate}</pubDate>
      <sparkle:version>${xml(version)}</sparkle:version>
      <sparkle:shortVersionString>${xml(version)}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>${xml(info.LSMinimumSystemVersion ?? fail("Info.plist has no LSMinimumSystemVersion"))}</sparkle:minimumSystemVersion>
      <sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>
      <sparkle:fullReleaseNotesLink>${xml(`${base}/tag/${tag}`)}</sparkle:fullReleaseNotesLink>
      <description sparkle:format="markdown">${cdata(readFileSync(notesFile, "utf8"))}</description>
      <enclosure url="${xml(`${base}/download/${tag}/${basename(dmg)}`)}" length="${statSync(dmg).size}" type="application/octet-stream" sparkle:edSignature="${xml(signature)}"/>
    </item>
  </channel>
</rss>
`);
