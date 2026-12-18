import {test, expect} from "e2e"
test.describe("Agent spend example",()=>{
 test.beforeEach(async({screen,app,browser})=>{
  await browser.route("https://cloud.umami.is/**",route=>route.fulfill({status:200,body:"", contentType:"application/javascript"}));
  await browser.emulateMedia({reducedMotion:"reduce",colorScheme:"dark"})
  await app.open("/tape/")
  await screen.getByRole("button","Agent view").waitFor()
 })
 test("ships Newsreader and Instrument Sans while keeping Geist for the UI",async({browser})=>{
  await expect.poll(()=>browser.evaluate(async()=>{
    await document.fonts.ready
    return ["h1 .claim",".intro .subtitle span",".compact h2","header .wordmark",".moment"].map(s=>getComputedStyle(document.querySelector(s)!).fontFamily.split(',')[0].replaceAll('"','').split("-")[0])
  })).toEqual(["Newsreader","Instrument Sans","Newsreader","Geist","Geist"])
 })
 test("uses completion times, not error status, to single out the overwritten result", async({browser})=>{
  await expect.poll(()=>browser.evaluate(()=>{
    let bars=[...document.querySelectorAll<HTMLElement>(".lane .fetch")];
    return {start:bars.map(b=>Math.round((b.getBoundingClientRect().left-b.parentElement!.getBoundingClientRect().left)*6000/b.parentElement!.getBoundingClientRect().width/10)*10),
    status:Array.from(document.querySelectorAll(".status"),el=>el.textContent),
    log:document.querySelector(".moment.stale")?.dataset.at}
  })).toEqual({start:[1020,1720],status:["200","200"],log:"3.42"})
 })
 for(const [width,height] of [[1440,900],[390,844],[320,568]]){
  test("compares the two totals at a fixed time, width "+width, async({browser,screen})=>{
    await browser.setViewport({width,height})
    const amount=()=>browser.evaluate(()=>Array.from(document.querySelectorAll(".screens img")).filter(el=>getComputedStyle(el).visibility==="visible").map(el=>el.getAttribute("alt")))
    const geometry=()=>browser.evaluate(()=>{let b=document.querySelector(".window")!.getBoundingClientRect();return [Math.round(b.width),Math.round(b.height)]})
    const dimensions=await geometry()
    await screen.getByRole("button",/log.*Rendered 7d/i).tap()
    await screen.getByRole("button","Agent view").tap()
    await expect.poll(amount).toEqual(["1h selected, $48 shown. The chart spans minutes."])
    await screen.getByRole("radio",/Before fix/).tap()
    await expect.poll(amount).toEqual(["1h selected, $8,412 shown. The chart spans days of the week."])
    await screen.getByRole("radio",/Before fix/).press("ArrowRight")
    await expect.poll(amount).toEqual(["1h selected, $48 shown. The chart spans minutes."])
    await expect.poll(geometry).toEqual(dimensions)
    await screen.getByRole("button","Recording").tap()
    await expect(screen.getByRole("button",/log.*Rendered 7d/i)).toHaveAttribute("aria-current","time")
    await expect.poll(geometry).toEqual(dimensions)
  })
 }
})
