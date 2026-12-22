import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");

test("local files are scoped to case and person; merge leaves the profile unchanged", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.route("**/*", route => {
      const file = new URL(route.request().url()).pathname.split("/").pop();
      if (!["index.html", "notebook-prompts.mjs", "defense.mjs"].includes(file)) return route.abort();
      const body = readFileSync(new URL("../public/admin/" + file, import.meta.url), "utf8");
      return route.fulfill({ body, contentType: file.endsWith(".mjs") ? "text/javascript" : "text/html" });
    });
    await page.goto("https://test.invalid/admin/index.html");
    await page.evaluate(() => {
      const select = document.querySelector("#active-case");
      select.add(new Option("Test", "case1"));
      document.querySelector("#profile-form [name=name]").value = "Test";
    });
    await page.locator("#defense-files").setInputFiles({ name: "test.txt", mimeType: "text/plain", buffer: Buffer.from("test") });
    await page.evaluate(() => window.prepareDefenseSave("case1")("one"));
    const select = async id => {
      await page.evaluate(value => {
        const form = document.querySelector("#profile-form");
        form.elements.editId.value = value;
        form.dispatchEvent(new Event("profile-selected"));
      }, id);
      await page.waitForFunction(() => !document.querySelector("#defense-files").disabled);
    };
    await select("two");
    assert.equal(await page.locator("#defense-list").textContent(), "");
    await select("one");
    assert.match(await page.locator("#defense-list").textContent(), /test.txt/);
    await page.locator("#defense-work summary").click();
    await page.locator("#defense-start").click();
    const header = "🚨 SUÇLAMA 1: Test\nEYLEM: Eylem 1\nTCK: Belirtilmemiş";
    await page.fill("#defense-answer", header);
    await page.click("#defense-next");
    await page.fill("#defense-answer", "KİŞİ: Test\n" + header + '\nİDDİA: A\nDELİLLER: B\nSAVUNMA:\nİsnadın açık reddi (Kendisi): "Hayır." [Test, s. 1]\n👥 OLAYLA DAHLİ OLANLAR: C');
    await page.click("#defense-next");
    assert.match(await page.inputValue("#defense-output textarea"), /Hayır/);
    assert.equal(await page.inputValue("#profile-form [name=summary]"), "");
  } finally { await browser.close(); }
});
