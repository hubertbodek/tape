// The daemon suite's `test`: every test gets a fresh ready recording of its own in the run's library. A test that
// needs the library to hold still asks for `own` instead: a daemon of its own (own.ts).
import { test as base } from "@e2e-dev/web";
import type config from "../daemon.config.ts";
import { withOwnDaemon, type OwnDaemon } from "./own.ts";

export const test = base.extend<{ recording: string; own: OwnDaemon }, {}, typeof config>({
  recording: async ({ browser, services }, use) => {
    await use(await services[browser.name as "chromium" | "webkit"].add());
  },
  // Three recordings: enough for the library to scroll in a short window.
  own: async ({}, use) => {
    await withOwnDaemon(3, use);
  },
});
export { describe } from "@e2e-dev/web";
