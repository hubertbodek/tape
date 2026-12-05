// Screenshots of the library and one recording page, light and dark: node scripts/ui-screenshots.ts <base> <id> <outdir>
import { chromium } from "playwright";
const [base, id, out] = process.argv.slice(2);
const b = await chromium.launch();
for (const scheme of ["light", "dark"] as const) {
  const p = await b.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme, deviceScaleFactor: 1 });
  await p.goto(`${base}/`);
  await p.waitForTimeout(800);
  await p.screenshot({ path: `${out}/library-${scheme}.png` });
  await p.goto(`${base}/r/${id}`);
  await p.waitForTimeout(1200);
  await p.evaluate(() => {
    const v = document.querySelector("video") as HTMLVideoElement;
    v.currentTime = 1.6;
  });
  await p.waitForTimeout(600);
  const rows = p.locator("[data-event] > button");
  const n = await rows.count();
  for (let i = 0; i < n; i++) {
    if ((await rows.nth(i).innerText()).includes("500")) {
      await rows.nth(i).click();
      break;
    }
  }
  await p.waitForTimeout(500);
  await p.screenshot({ path: `${out}/recording-${scheme}.png` });
}
await b.close();
