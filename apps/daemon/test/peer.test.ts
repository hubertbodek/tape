import { describe, expect, it } from "vitest";
import { appNameFromPath, browserLabel } from "../src/daemon/peer.ts";

describe("browser name from the connection's owner", () => {
  it("takes the outermost app bundle, so a helper process names its browser", () => {
    expect(appNameFromPath("/Applications/Helium.app/Contents/MacOS/Helium")).toBe("Helium");
    expect(
      appNameFromPath(
        "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/148.0/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper",
      ),
    ).toBe("Google Chrome");
    expect(appNameFromPath("/usr/local/bin/node")).toBeUndefined();
  });

  it("keeps the Chromium version the extension reported", () => {
    expect(browserLabel("Helium", "Google Chrome 148")).toBe("Helium 148");
    expect(browserLabel("Arc", "Chromium")).toBe("Arc");
  });
});
