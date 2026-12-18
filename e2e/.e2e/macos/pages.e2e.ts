import {test, expect} from "e2e";
import type {Browser} from "@e2e-dev/web";

async function playsAt(browser:Browser, start:number) {
  await expect.poll(()=>browser.evaluate((seconds)=>{
    const video=document.querySelector<HTMLVideoElement>("#demo")!;
    const box=video.getBoundingClientRect();
    return video.currentTime>seconds && video.currentTime<seconds+5 && video.controls && !video.paused &&
      box.top>=-1 && box.bottom<=innerHeight+1 && box.left>=-1 && box.right<=innerWidth+1;
  },start)).toBe(true);
}

test.describe("Landing page preview",()=>{
  for (const [page,play] of [["b",/^Play demo/],["c",/^Play demo/],["d",/^Watch demo$/]] as const) {
    test.describe(page.toUpperCase(),()=>{
      test.beforeEach(async({app,screen})=>{
        await app.open("/tape/compare/"+page+"/");
        await screen.getByRole("link",play).waitFor();
      });

      test("links both CTAs to the installation guide",async({screen})=>{
        const buttons=screen.getByRole("link","Get Tape for Mac");

        await expect(buttons).toHaveCount(2);
        await expect(buttons.nth(0)).toHaveAttribute("href","https://github.com/hubertbodek/tape#install");
        await expect(buttons.nth(1)).toHaveAttribute("href","https://github.com/hubertbodek/tape#install");
      });
      test("does not fetch the demo on arrival",async({browser})=>{
        await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>("#demo")!.readyState)).toBe(0);
      });
      for(const [width,height] of [[1440,900],[390,844],[320,568],[844,390]]) {
        test("opens film at "+width+" by "+height,async({browser,screen})=>{
          await browser.setViewport({width,height});
          await screen.getByRole("link",play).tap();

          await expect(screen.getByRole("dialog","Tape demo")).toBeVisible();
          await playsAt(browser,0);
        });
      }
      test("jumps to the second chapter",async({browser,screen})=>{
        await screen.getByRole("link",play).tap();
        const chapter = screen.getByRole("button",/Inspect/);
        await chapter.waitFor();
        await chapter.tap();

        await playsAt(browser,6);
        await expect(chapter).toHaveAttribute("aria-current","step");
      });
      test("closes and pauses the film",async({browser,screen})=>{
        await screen.getByRole("link",play).tap();
        const close = screen.getByRole("button","Close demo");
        await close.waitFor();
        await close.tap();

        await expect(screen.getByRole("dialog","Tape demo")).not.toBeVisible();
        await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>("#demo")!.paused)).toBe(true);
      });
      test("opens the agents question independently",async({screen})=>{
        await screen.getByText("Which agents can read my recordings?").tap();

        await expect(screen.getByText(/Open Connect Agent in Tape/)).toBeVisible();
        await expect(screen.getByText(/An Apple silicon Mac with/)).not.toBeVisible();
      });
      if(page==='b'){
        test("starts the film from the selected second",async({browser,screen})=>{
          const ruler=screen.getByRole("slider","Seek in the demo");
          await ruler.press("PageUp");await ruler.press("PageUp");await ruler.press("PageUp");
          await ruler.press("Enter");

          await playsAt(browser,6.8);
        });
        test("pauses the wave",async({screen})=>{
          await screen.getByRole("button","Pause motion").tap();

          await expect(screen.getByRole("button","Resume motion")).toBeVisible();
        });
        test("resumes a paused wave",async({screen})=>{
          await screen.getByRole("button","Pause motion").tap();
          const resume=screen.getByRole("button","Resume motion");
          await resume.waitFor();
          await resume.tap();

          await expect(screen.getByRole("button","Pause motion")).toBeVisible();
        });
      }
      if(page==='c'){
        test("animates the mascot when activated",async({screen})=>{
          const button=screen.getByRole("button", /(Click|Tap) me!/);
          await button.tap();

          await expect(button).toHaveAttribute("data-jump","playing");
        });
        test("opens the request chapter",async({browser,screen})=>{
          await screen.getByRole("link",/Catch it in the act/).tap();

          await playsAt(browser,6);
        });
      }
      if(page==='d'){
        test("opens the request view",async({screen})=>{
          await screen.getByRole("button","Network").tap();

          await expect(screen.getByRole("button","Timeline")).toHaveAttribute("aria-pressed","false");
          await expect(screen.getByRole("button","Network")).toHaveAttribute("aria-pressed","true");
          await expect(screen.getByText(/Both requests returned 200, but the seven-day response arrived last/)).toBeVisible();
          await expect(screen.getByRole("link","Watch the request inspection")).toBeVisible();
        });
        test("plays from the pasted link in the agent view",async({screen,browser})=>{
          await screen.getByRole("button","Agent").tap();
          const view=screen.getByRole("link","Watch the coding agent analyze the recording");
          await view.waitFor();
          await view.tap();

          await playsAt(browser,14);
        });
      }
    });
  }
});
