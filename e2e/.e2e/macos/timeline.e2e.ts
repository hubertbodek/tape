import {test, expect} from "e2e"

test.describe("Tape recording tracks",()=>{
 test.beforeEach(async({browser,app,screen})=>{
  await browser.route("https://cloud.umami.is/**",route=>route.fulfill({status:200,body:"", contentType:"application/javascript"}));
  await browser.emulateMedia({reducedMotion:"reduce",colorScheme:"light"})
  await app.open("/tape/")
  await screen.getByRole("slider","Seek in the recording").waitFor()
 })
 test("shows the four lanes and all eight recording events",async({browser,screen})=>{
  await expect.poll(()=>browser.evaluate(()=>Array.from(document.querySelectorAll(".controls .label"),el=>el.textContent))).toEqual(["Voice","Clicks","Network","Console"])
  await expect.poll(()=>browser.evaluate(()=>Array.from(document.querySelectorAll(".lane"),el=>el.childElementCount))).toEqual([2,2,2,2])
  await expect(screen.getByRole("group","Recording timeline").getByRole("button")).toHaveCount(8)
 })
 for(const [label,pattern,at] of [["selects the recording's click",/click.*1h$/i,1.7],["selects the longer request",/fetch.*range=7d.*200/i,1.02],["selects the late response",/log.*Rendered 7d/i,3.42]] as const){
  test(label+" on the ruler",async({browser,screen})=>{
    await screen.getByRole("button",pattern).tap()

    await expect.poll(()=>browser.evaluate((time)=>{
      const rail=document.querySelector(".track")!.getBoundingClientRect()
      const current=document.querySelector(".playhead")!.getBoundingClientRect()
      return Math.abs(current.left-rail.left-rail.width*time/6)<1.9
    },at)).toBe(true)
  })
 }
 test("the agent has a terminal header without Tape branding",async({screen,browser})=>{
   await screen.getByRole("button","Agent view").tap()

   await expect(screen.getByText("Coding agent")).toBeVisible()
   await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLElement>(".window .bar")!.innerText.includes("tape"))).toBe(false)
   await expect(screen.getByRole("button","Recording")).toBeVisible()
 })
 test("restores the Tape header on return",async({screen,browser})=>{
   await screen.getByRole("button","Agent view").tap()
   await screen.getByRole("button","Recording").tap()

   await expect(screen.getByText("Coding agent")).not.toBeVisible()
   await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLElement>(".window .bar")!.innerText.includes("tape://42"))).toBe(true)
 })
 test("the late response stays visible when the list shrinks on a phone",async({screen,browser})=>{
   await screen.getByRole("button",/log.*Rendered 7d/i).tap()
   await browser.setViewport({width:390,height:844})

   await expect.poll(()=>browser.evaluate(()=>{
     const current=document.querySelector(".moment[aria-current]")!.getBoundingClientRect()
     const list=document.querySelector(".events")!.getBoundingClientRect()
     return current.top>=list.top && current.bottom<=list.bottom+1 && list.bottom<=innerHeight+1
   })).toBe(true)
   await expect(screen.getByRole("button",/log.*Rendered 7d/i)).toHaveAttribute("aria-current","time")
 })
})
