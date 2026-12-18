import {test, expect} from "e2e"

test.describe("Tape typography",()=>{
 test.beforeEach(async({browser,app,screen})=>{
  await browser.emulateMedia({reducedMotion:"reduce",colorScheme:"light"})
  await app.open("/tape/compare/type/")
  await screen.getByRole("button","Następny krój").waitFor()
 })
 const launch=/Porównaj/
 const samples=[
  ["1","Bricolage Grotesque","Hanken Grotesk"],
  ["2","Newsreader","Instrument Sans"],
  ["3","Space Grotesk","IBM Plex Mono"],
  ["4","Anton","Space Grotesk"],
  ["5","Syne","Manrope"],
  ["0","Geist","Geist"],
 ] as const
 test("offers the five new pairs with the original for reference",async({screen})=>{
   await screen.getByRole("button",launch).tap()

   await expect(screen.getByRole("dialog","Wybierz typografię")).toBeVisible()
   await expect(screen.getByRole("dialog","Wybierz typografię").getByRole("button",/^\d /)).toHaveCount(6)
 })
 for(const [number,heading,subtitle] of samples) {
  test("selects "+heading+" from the board",async({screen,browser})=>{
    if(number==="2")await screen.getByRole("button","Następny krój").tap()
    await screen.getByRole("button",launch).tap()
    await screen.getByRole("button",new RegExp("^"+number+" "+heading)).tap()

    await expect.poll(()=>browser.evaluate(async()=>{
      await document.fonts.ready
      const family=(selector:string)=>getComputedStyle(document.querySelector(selector)!).fontFamily.split(",")[0].replaceAll('"','').split("-")[0]
      return [family("h1 .claim"),family(".intro .subtitle span"),family(".compact h2"),family("header .wordmark"),family(".moment"),family(".time.mono")]
    })).toEqual([heading,subtitle,heading,"Geist","Geist","Geist Mono"])
    await expect(screen.getByRole("dialog","Wybierz typografię")).not.toBeVisible()
  })
  test("shortcut "+number+" chooses "+heading,async({screen,browser})=>{
    if(number==="2")await browser.keyboard.press("1")
    await browser.keyboard.press(number)

    await expect(screen.getByRole("button",launch)).toContainText(number)
    await expect.poll(()=>browser.evaluate(()=>new URL(location.href).searchParams.get("font"))).toBe(number)
  })
 }
 test("the previous pairing wraps to Geist",async({screen,browser})=>{
    await browser.keyboard.press("1")
    await screen.getByRole("button","Poprzedni krój").tap()

    await expect(screen.getByRole("button",launch)).toContainText("Geist")
 })
 test("loading a selected URL preserves the choice",async({screen,browser})=>{
    await browser.keyboard.press("1")
    await browser.keyboard.press("ArrowRight")
    await browser.waitForURL(/font=2/)
    await browser.reload()

    await expect(screen.getByRole("button",launch)).toContainText("Newsreader")
 })
 test("changing style keeps the selected frame",async({screen,browser})=>{
    const row=screen.getByRole("button",/click.*1h$/i)
    await row.tap()
    await screen.getByRole("button","Następny krój").tap()

    await expect(row).toHaveAttribute("aria-current","time")
    await expect.poll(()=>browser.evaluate(()=>{
       const v=document.querySelector<HTMLVideoElement>("#dashboard")!
       return v.readyState>=2 && v.paused && Math.abs(1.7-v.currentTime)<.031
    })).toBe(true)
 })
 test("changing style preserves the agent",async({screen,browser})=>{
    await screen.getByRole("button","Agent view").tap()
    await browser.keyboard.press("5")

    await expect(screen.getByText("Coding agent")).toBeVisible()
    await expect(screen.getByRole("region","Example agent response")).toContainText("arrived 1.5 s later")
    await expect(screen.getByRole("button",launch)).toContainText("Syne")
 })
 test("arrow keys still scrub when the slider is focused",async({screen,browser})=>{
    const range=screen.getByRole("slider","Seek in the recording")
    await range.press("End")
    await range.press("ArrowLeft")

    await expect.poll(()=>browser.evaluate(()=>document.querySelector<HTMLInputElement>(".track input")?.valueAsNumber)).toBe(5.99)
    await expect(screen.getByRole("button",launch)).toContainText("Newsreader")
 })
 test("closing the comparison preserves focus and selected pair",async({screen,browser})=>{
    await screen.getByRole("button",launch).tap()
    await screen.getByRole("dialog","Wybierz typografię").waitFor()
    await browser.keyboard.press("Escape")

    await expect(screen.getByRole("dialog","Wybierz typografię")).not.toBeVisible()
    await expect(screen.getByRole("button",launch)).toContainText("Newsreader")
    await expect.poll(()=>browser.evaluate(()=>document.activeElement?.classList.contains("choose"))).toBe(true)
 })
 test("chooses a lower sample on a phone",async({screen,browser})=>{
    await browser.setViewport({width:390,height:844})
    await screen.getByRole("button",launch).tap()
    await screen.getByRole("button",/^5 Syne/).tap()

    await expect(screen.getByRole("button",launch)).toContainText("Syne")
    await expect(screen.getByRole("button","Agent view")).toBeVisible()
 })
 test("the theme survives a change of type",async({screen,browser})=>{
    await screen.getByRole("button","Dark mode").tap()
    await browser.keyboard.press("4")

    await expect(screen.getByRole("button","Dark mode")).toHaveAttribute("aria-pressed","false")
    await expect.poll(()=>browser.evaluate(()=>getComputedStyle(document.documentElement).backgroundColor)).toBe("rgb(242, 242, 242)")
 })
})
