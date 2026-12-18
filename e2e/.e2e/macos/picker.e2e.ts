import {test, expect} from "e2e";

test.describe("Review toolbar",()=>{
  test.beforeEach(async({browser,app,screen})=>{
    await browser.route("https://cloud.umami.is/**",route=>route.fulfill({status:200,body:"", contentType:"application/javascript"}));
    await app.open("/tape/compare/");
    await screen.getByRole("navigation","Wybierz wariant").waitFor();
  });

  for (const [key,label,heading] of [["1","A Kaseta","Just hit"],["2","B Sygnał","Give your agent"],["3","C Bug","Catch bugs"],["4","D Pulpit","Bug reports"]]) {
    test("key "+key+" opens "+label,async({browser,screen})=>{
      const nav=screen.getByRole("navigation","Wybierz wariant");
      await nav.getByRole("link","Wszystkie warianty").press(key);

      await expect(nav.getByRole("link",label)).toHaveAttribute("aria-current","page");
      await expect.poll(()=>browser.evaluate(()=>document.querySelector("iframe")?.contentDocument?.querySelector("h1")?.textContent?.trim()||"")).toContain(heading);
    });
  }
  test("fits the phone preview into the same window",async({browser,screen})=>{
    await screen.getByRole("navigation","Wybierz wariant").getByRole("link","C Bug").tap();
    await browser.locator("iframe").waitFor();
    await screen.getByRole("button","Widok telefonu").tap();

    await expect.poll(()=>browser.evaluate(()=>{
      const f=document.querySelector("iframe")!;
      const box = f.getBoundingClientRect();
      return f.contentWindow?.innerWidth===390 && f.contentWindow?.innerHeight===844 && box.top>=0 && box.bottom<=innerHeight;
    })).toBe(true);
  });
  test("shows the gallery again without leaving a live document",async({browser,screen})=>{
    const nav=screen.getByRole("navigation","Wybierz wariant");
    await nav.getByRole("link","B Sygnał").tap();
    await browser.locator("iframe").waitFor();
    await nav.getByRole("link","Wszystkie warianty").tap();

    await expect(browser.locator("iframe")).toHaveCount(0);
    await expect(screen.getByRole("main").getByRole("link")).toHaveCount(4);
  });
});
