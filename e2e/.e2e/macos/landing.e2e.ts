import {test, expect} from "e2e"
import type {Browser} from "@e2e-dev/web"

const player="Seek in the recording";
const title=/^Watch demo/;
async function stillAt(browser: Browser, time: number) {
  await expect.poll(()=>browser.evaluate((seconds)=>{
    const video=document.querySelector<HTMLVideoElement>("#dashboard")!
    return video.paused && video.readyState>=2 && !video.seeking && Math.abs(video.currentTime-seconds)<.034
  },time)).toBe(true)
}
async function filmAt(browser: Browser, time: number) {
 await expect.poll(()=>browser.evaluate((seconds)=>{
   const video=document.querySelector<HTMLVideoElement>("#demo")!
   const b=video.getBoundingClientRect()
   return !video.paused && video.currentTime>seconds && video.currentTime<seconds+5 && b.left>=-1 && b.right<=innerWidth+1 && b.top>=-1 && b.bottom<=innerHeight+1
 },time)).toBe(true)
}

test.describe("Tape landing page",()=>{
 test.beforeEach(async({browser,app,screen})=>{
  await browser.route("https://cloud.umami.is/**",route=>route.fulfill({status:200,body:"", contentType:"application/javascript"}));
  await browser.emulateMedia({reducedMotion:"reduce",colorScheme:"light"});
  await app.open("/tape/");
  await screen.getByRole("slider",player).waitFor();
 })
 test("takes visitors to the Mac instructions",async({screen})=>{
  await expect(screen.getByRole("link","Get Tape for Mac")).toHaveAttribute("href","https://github.com/hubertbodek/tape#install")
 })
 test("keeps a still preview and defers the film with reduced motion",async({browser,screen})=>{
  await expect(screen.getByRole("button","Play recording")).toBeVisible()
  await expect.poll(()=>browser.evaluate(()=>Array.from(document.querySelectorAll("video")).map(v=>[v.readyState,v.paused]))).toEqual([[0,true],[0,true]])
 })
 test("plays to the failure once on arrival",async({browser,screen})=>{
  await browser.emulateMedia({reducedMotion:"no-preference"})
  await browser.reload();
  await screen.getByRole("button","Pause recording").waitFor();
  await screen.getByRole("button","Play recording").waitFor({timeout:8000});
  await expect.poll(()=>browser.evaluate(()=>{
    const v=document.querySelector<HTMLVideoElement>("#dashboard")!
    return v.paused && v.currentTime>=4.04 && v.currentTime<4.2 && v.muted && !v.loop
  })).toBe(true)
  await expect(screen.getByRole("button",/log.*Rendered 7d/i)).toHaveAttribute("aria-current","time")
 })
 for (const [label,pattern,time] of [
    ["voice",/voice.*Seven days/i,.15],["week",/click.*7d$/i,1],["7 day fetch",/fetch.*range=7d.*200/i,1.02],
    ["hour",/click.*1h$/i,1.7],["hourly fetch",/fetch.*range=1h.*200/i,1.72],["correct total",/log.*Rendered 1h/i,1.92],
    ["stale total",/log.*Rendered 7d/i,3.42],["question",/voice.*eight grand/i,4.11]
 ] as const){
  test("opens the correct frame from a cold start for "+label,async({browser,screen})=>{
    const row=screen.getByRole("button",pattern);
    await row.tap()

    await stillAt(browser,time)
    await expect(row).toHaveAttribute("aria-current","time")
    await expect(screen.getByRole("button","Play recording")).toBeVisible()
  })
 }
 test("keyboard seek selects an earlier event",async({screen,browser})=>{
  const range=screen.getByRole("slider",player);
  await range.press("Home")
  await range.press("PageUp");await range.press("PageUp");

  await stillAt(browser,1.2)
  await expect(screen.getByRole("button",/fetch.*range=7d.*200/i)).toHaveAttribute("aria-current","time")
 })
 test("keyboard playback starts from the chosen frame",async({screen,browser})=>{
   const range=screen.getByRole("slider",player);
   await range.press("Home"); await range.press("PageUp"); await range.press("Enter");
   await expect(screen.getByRole("button","Pause recording")).toBeVisible()
   await expect.poll(()=>browser.evaluate(()=>{
     const v=document.querySelector<HTMLVideoElement>("#dashboard")!
     return !v.paused && v.currentTime>.62 && v.currentTime<2.8
   })).toBe(true)
 })
 test("replays from the end",async({browser,screen})=>{
   await screen.getByRole("slider",player).press("End");
   await screen.getByRole("button","Play recording").tap()

   await expect.poll(()=>browser.evaluate(()=>{
     const v=document.querySelector<HTMLVideoElement>("#dashboard")!
     return !v.paused && v.currentTime>.025 && v.currentTime<=2.5
   })).toBe(true)
 })
 test("pausing preserves the current frame",async({screen,browser})=>{
   await screen.getByRole("button","Play recording").tap()
   const pause=screen.getByRole("button","Pause recording");await pause.waitFor();await pause.tap()

   await expect(screen.getByRole("button","Play recording")).toBeVisible()
   await expect.poll(()=>browser.evaluate(()=>{
     const v=document.querySelector<HTMLVideoElement>("#dashboard")!
     return v.paused && v.readyState>=2 && !v.ended
   })).toBe(true)
 })
 test("agent identifies the late weekly request and a fix",async({screen,browser})=>{
    await screen.getByRole("button","Play recording").tap()
    await screen.getByRole("button","Pause recording").waitFor()
    await screen.getByRole("button","Agent view").tap()
    const reply=screen.getByRole("region","Example agent response")

    await expect(reply).toContainText('tape://42')
    await expect(reply).toContainText('700 ms')
    await expect(reply).toContainText('1.5 s later')
    await expect(reply).toContainText("Only render the latest request’s data.")
    await expect(screen.getByRole("slider",player)).not.toBeVisible()
    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>("#dashboard")!.paused)).toBe(true)
 })
 test("returning restores the selected event",async({screen,browser})=>{
    const row=screen.getByRole("button",/click.*1h$/i)
    await row.tap()
    await screen.getByRole("button","Agent view").tap()
    await screen.getByRole("button","Recording").tap()

    await expect(row).toHaveAttribute("aria-current","time")
    await stillAt(browser,1.7)
    await expect(screen.getByRole("button","Agent view")).toHaveAttribute("aria-expanded","false")
 })
 for(const [width,height] of [[1440,900],[1280,720],[390,844],[320,568],[844,390]]){
  test("shows the full demo at "+width+" by "+height,async({screen,browser})=>{
    await browser.setViewport({width,height})
    await screen.getByRole("link",title).tap()

    await expect(screen.getByRole("dialog","Tape demo")).toBeVisible()
    await filmAt(browser,0)
  })
 }
 for(const [chapter,seconds] of [["Record",0],["Inspect",6],["Ask your agent",14],["See the fix",20]] as const){
  test("plays the chapter "+chapter,async({screen,browser})=>{
    await screen.getByRole("link",title).tap()
    const item=screen.getByRole("button",new RegExp(chapter));
    await item.waitFor()
    if(seconds===0)await screen.getByRole("button",/Ask your agent/).tap()
    await item.tap()

    await filmAt(browser,seconds)
    await expect(item).toHaveAttribute("aria-current","step")
  })
 }
 test("closing the film returns focus to Watch demo",async({screen,browser})=>{
    const link=screen.getByRole("link",title)
    await link.tap()
    await screen.getByRole("button","Close demo").press("Escape")

    await expect(screen.getByRole("dialog","Tape demo")).not.toBeVisible()
    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>("#demo")!.paused && document.activeElement===document.querySelector("[data-play]"))).toBe(true)
 })
 test("stops the inline example during the film",async({screen,browser})=>{
    await screen.getByRole("button","Play recording").tap()
    await screen.getByRole("button","Pause recording").waitFor()
    await screen.getByRole("link",title).tap()

    await filmAt(browser,0)
    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLVideoElement>("#dashboard")!.paused)).toBe(true)
 })
 test("shows the selected dark design at time zero with light OS settings",async({browser,screen})=>{
    await expect(screen.getByRole("button","Dark mode")).toHaveAttribute("aria-pressed","true")
    await expect.poll(()=>browser.evaluate(()=>getComputedStyle(document.documentElement).backgroundColor)).toBe("rgb(10, 10, 10)")
    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLInputElement>('.track input')!.valueAsNumber)).toBe(0)
    await expect.poll(()=>browser.evaluate(()=>document.querySelectorAll(".moment[aria-current]").length)).toBe(0)
  })
  test("uses the light colors from Deck after toggling",async({browser,screen})=>{
    await screen.getByRole("button","Dark mode").tap()
    await expect(screen.getByRole("button","Dark mode")).toHaveAttribute("aria-pressed","false")
    await expect.poll(()=>browser.evaluate(()=>getComputedStyle(document.documentElement).backgroundColor)).toBe("rgb(242, 242, 242)")
 })
 test("keeps dark by default after an OS theme change",async({browser,screen})=>{
    await browser.emulateMedia({colorScheme:"dark"})
    await expect(screen.getByRole("button","Dark mode")).toHaveAttribute("aria-pressed","true")
    await expect.poll(()=>browser.evaluate(()=>getComputedStyle(document.documentElement).backgroundColor)).toBe("rgb(10, 10, 10)")
 })
 test("turns light mode on and dark mode back on",async({screen,browser})=>{
    const toggle=screen.getByRole("button","Dark mode")
    await toggle.tap();await toggle.tap()

    await expect(toggle).toHaveAttribute("aria-pressed","true")
    await expect.poll(()=>browser.evaluate(()=>getComputedStyle(document.documentElement).backgroundColor)).toBe("rgb(10, 10, 10)")
 })
 test("keeps chosen theme if system changes to dark",async({screen,browser})=>{
    const toggle=screen.getByRole("button","Dark mode")
    await toggle.tap();await browser.emulateMedia({colorScheme:"dark"})

    await expect(toggle).toHaveAttribute("aria-pressed","false")
    await expect.poll(()=>browser.evaluate(()=>getComputedStyle(document.documentElement).backgroundColor)).toBe("rgb(242, 242, 242)")
 })
 test("answers which agents can read the link",async({screen})=>{
    await screen.getByRole("link","FAQ").tap()
    await screen.getByText("Which agents can read my recordings?").tap()
    await expect(screen.getByText(/Open Connect Agent in Tape/)).toBeVisible()
    await expect(screen.getByText(/An Apple silicon Mac with/)).not.toBeVisible()
 })
})
