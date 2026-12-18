import {test, expect} from "e2e";
import type {Browser} from "@e2e-dev/web";

async function playsAt(browser:Browser, start:number) {
  await expect.poll(()=>browser.evaluate((seconds)=>{
    const video=document.querySelector<HTMLVideoElement>("#demo")!;
    const box=video.getBoundingClientRect();
    return video.currentTime>seconds && video.currentTime<seconds+5 && video.controls && !video.paused &&
      box.top>=-1 && box.bottom<=innerHeight+1;
  },start)).toBe(true);
}

test.describe("Tape site",()=>{
  test.beforeEach(async({browser,app,screen})=>{
    await browser.route("https://cloud.umami.is/**",route=>route.fulfill({status:200,body:"", contentType:"application/javascript"}));
    await app.open("/tape/compare/a/");
    await screen.getByRole("slider","Seek in the demo").waitFor();
  });
  const cta = /^Play demo$/;
  test("opens the install guide from the hero and the footer",async({screen})=>{
    const links=screen.getByRole("link","Get Tape for Mac");

    await expect(links).toHaveCount(2);
    await expect(links.nth(0)).toHaveAttribute("href","https://github.com/hubertbodek/tape#install");
    await expect(links.nth(1)).toHaveAttribute("href","https://github.com/hubertbodek/tape#install");
  });
  test("leaves the product demo unloaded on arrival",async({browser})=>{
    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>("#demo")!.readyState)).toBe(0);
  });
  test("runs the muted cassette when it comes into view",async({browser})=>{
    await expect.poll(()=>browser.evaluate(()=>{
      const cassette=document.querySelector<HTMLVideoElement>(".cassette")!;
      return cassette.currentTime>0 && cassette.muted;
    })).toBe(true);
  });
  test("skips the animation for reduced motion",async({browser,screen})=>{
    await browser.emulateMedia({reducedMotion:"reduce"});
    await browser.reload();
    await screen.getByRole("link","Watch the Tape demo").hover();

    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>(".cassette")!.currentSrc)).toBe("");
  });
  test("the cassette starts the product film",async({browser,screen})=>{
    await screen.getByRole("link","Watch the Tape demo").tap();

    await playsAt(browser,0);
  });
  test("Play demo starts on a narrow phone",async({browser,screen})=>{
    await browser.setViewport({width:320,height:568});
    await screen.getByRole("link",cta).tap();

    await playsAt(browser,0);
  });
  test("the poster opens the native player",async({browser,screen})=>{
    await screen.getByRole("button","Watch demo from the start").tap();

    await playsAt(browser,0);
  });
  for (const [label,seconds] of [["Show the bug",0],["Compare both requests",6],["Paste one link",14]] as const) {
    test("plays the chapter "+label, async({browser,screen})=>{
      const chapter=screen.getByRole("link",new RegExp(label));
      await chapter.tap();

      await playsAt(browser,seconds);
      await expect(chapter).toHaveAttribute("aria-current","step");
    });
  }
  test("Enter plays from the selected point on the waveform",async({browser,screen})=>{
    const range=screen.getByRole("slider","Seek in the demo");
    await range.press("PageUp");
    await range.press("PageUp");
    await range.press("PageUp");
    await range.press("Enter");

    await playsAt(browser,7);
    await expect(screen.getByRole("link",/Compare both requests/)).toHaveAttribute("aria-current","step");
  });
  test("scrolling to the FAQ pauses the demo",async({browser,screen})=>{
    await screen.getByRole("link",cta).tap();
    await browser.locator('a[data-start="0"][aria-current="step"]').waitFor();
    await browser.evaluate(()=>document.querySelector("#faq")!.scrollIntoView({behavior:"instant"}));

    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>("#demo")!.paused)).toBe(true);
  });
  test("exiting full screen preserves playback",async({browser,screen})=>{
    await screen.getByRole("link","Play demo in full screen").tap();
    await browser.locator("video:fullscreen").waitFor();
    await browser.evaluate(()=>document.exitFullscreen());

    await playsAt(browser,0);
    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>("#demo")!.currentTime)).toBeGreaterThan(1.3);
  });
  test("the last frame shows the full duration",async({browser,screen})=>{
    const range=screen.getByRole("slider","Seek in the demo");
    await range.press("End");
    await range.press("Enter");

    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>("#demo")!.ended)).toBe(true);
    await expect(range).toHaveAttribute("aria-valuetext","00:24 of 00:24");
    await expect(browser.locator("#elapsed")).toHaveText("00:24");
    await expect(screen.getByRole("link",/Paste one link/)).not.toHaveAttribute("aria-current","step");
  });
  test("the second FAQ opens independently",async({screen})=>{
    await screen.getByText("Which coding agents can I use?").tap();

    await expect(screen.getByText(/Open Connect Agent in Tape/)).toBeVisible();
    await expect(screen.getByText(/You’ll need an Apple silicon Mac/)).not.toBeVisible();
  });
});
