import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutInfo, EXTENSION_DIR, extensionHash, REPO_ROOT, syncExtension } from "../src/core/checkout.ts";
import { tempHome } from "./helpers.ts";

describe("extension sync", () => {
  it("copies the extension with a stamp whose hash matches the source", async () => {
    const dest = join(await tempHome(), "extension");
    const hash = await syncExtension(EXTENSION_DIR, dest);
    expect(hash).toMatch(/^[0-9a-f]{12}$/);
    expect(hash).toBe(extensionHash(EXTENSION_DIR));
    expect(JSON.parse(await readFile(join(dest, "version.json"), "utf8")).hash).toBe(hash);
    // The stamp is not part of the fingerprint, so the copy hashes like its source.
    expect(extensionHash(dest)).toBe(hash);
    expect(await readdir(dest)).toEqual(expect.arrayContaining(["manifest.json", "sw.js", "icons"]));
  });

  it("changes the hash when a file changes and drops files the source no longer has", async () => {
    const home = await tempHome();
    const src = join(home, "src");
    const dest = join(home, "dest");
    await mkdir(join(src, "icons"), { recursive: true });
    await writeFile(join(src, "sw.js"), "one");
    await writeFile(join(src, "icons", "16.png"), "png");
    const first = await syncExtension(src, dest);
    await writeFile(join(dest, "stale.js"), "left over from another checkout");

    await writeFile(join(src, "sw.js"), "two");
    const second = await syncExtension(src, dest);
    expect(second).not.toBe(first);
    expect((await readdir(dest)).sort()).toEqual(["icons", "sw.js", "version.json"]);
    expect(await readFile(join(dest, "sw.js"), "utf8")).toBe("two");
  });
});

describe("checkoutInfo", () => {
  it("reports this repo's branch and commit", () => {
    const info = checkoutInfo();
    expect(info.path).toBeTruthy();
    expect(info.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(REPO_ROOT).toContain(info.path.split("/").pop()!);
  });
});
