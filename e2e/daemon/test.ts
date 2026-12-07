// The daemon suite's `test`: every test gets a fresh ready recording of its own in the run's library.
import { test as base } from "@e2e-dev/web";
import type config from "../daemon.config.ts";

export const test = base.extend<{ recording: string }, {}, typeof config>({
  recording: async ({ browser, services }, use) => {
    await use(await services[browser.name as "chromium" | "webkit"].add());
  },
});
export { describe } from "@e2e-dev/web";
