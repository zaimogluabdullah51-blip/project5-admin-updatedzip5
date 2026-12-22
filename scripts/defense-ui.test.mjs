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
      if (!["index.html", "notebook-prompts.mjs", "defense.mjs", "analysis-text.mjs"].includes(file)) return route.abort();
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
    const dropFiles = names => page.locator("#defense-files").evaluate((input,names)=>{
      const dataTransfer = new DataTransfer();
      for (const name of names) dataTransfer.items.add(new File(["ek"],name));
      for (const type of ["dragover","drop"]) input.dispatchEvent(new DragEvent(type,{dataTransfer,bubbles:true,cancelable:true}));
    },names);
    await dropFiles(["ek.pdf","ikinci.docx"]);
    assert.deepEqual(await page.locator("#defense-list div button:first-child").allTextContents(),["test.txt","ek.pdf","ikinci.docx"]);
    await dropFiles(["test.zip"]);
    assert.match(await page.locator("#defense-status").textContent(),/Yalnızca/);
    assert.equal(await page.locator("#defense-list div").count(),3);
    for (let i=0;i<2;i++) await page.locator("#defense-list").getByText("Kaldır").last().click();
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
    await page.click("#defense-start");
    const headers = [1,2].map(i=>"🚨 SUÇLAMA "+i+": Test\nEYLEM: Eylem "+i+"\nTCK: TCK 235");
    const respond = async text=>{
      await page.fill("#defense-answer",text);
      await page.click("#defense-next");
    };
    const response = h=>'KİŞİ: Test\n'+h+'\nİDDİA: A\nDELİLLER: B\nSAVUNMA:\nİsnadın açık reddi (Kendisi): "Hayır." [Tutanak, s. 1]\n👥 OLAYLA DAHLİ OLANLAR: C';
    await respond("👤 SANIK: Test, görevli.\n⚖️ SAVCILIK SUÇLAMALARI:\nSavcılık, iki isnat ileri sürüyor. Eylem 1 ve 2. [PDF s. 3]\n"+headers.join("\n\n"));
    await respond(response(headers[1]));
    assert.match(await page.textContent("#defense-feedback"),/eşleşmedi/);
    await respond(response(headers[0]));
    assert.ok((await page.inputValue("#defense-prompt")).includes(headers[1]));
    await page.click("#defense-back");
    assert.equal(await page.inputValue("#defense-answer"),response(headers[0]));
    await page.click("#defense-next");
    await respond(response(headers[1]));
    const draft = await page.inputValue("#parse-input");
    assert.doesNotMatch(draft, /Tutanak|PDF s\./);
    assert.match(draft,/^📂 .+\n\n👤 SANIK: Test, görevli\.\n\n⚖️ SAVCILIK SUÇLAMALARI:\n\nSavcılık,/);
    assert.deepEqual(draft.match(/SUÇLAMA \d/g),["SUÇLAMA 1","SUÇLAMA 2"]);
    assert.equal(await page.inputValue("#profile-form [name=summary]"),"");
    await page.fill("#parse-input","");
    await page.click("#defense-openai summary");
    const calls = [];
    await page.route("**/api/admin/defense-analysis", route => {
      const body = route.request().postDataJSON();
      calls.push(body);
      return route.fulfill({json: body.charge ? {
        claim:"İddia metni", evidence:[], people:[],
        defense:[{category:"İsnadın açık reddi",speaker:"Müdafii",quote:"test"}]
      } : {charges:["1","2"].map(action=>({title:"Test",action,tck:"TCK 235",basis:"örnek"}))}});
    });
    assert.equal(await page.locator("#profile-form #defense-indictment").count(),0);
    assert.equal(await page.locator("#case-form #case-indictment").count(),1);
    const texts = ["örnek","ikinci","üçüncü".repeat(60000),"dördüncü","beşinci"];
    page.on("dialog",dialog=>dialog.accept());
    const documents = texts.map((_,i)=>({id:String(i),name:i ? "ek"+i+".txt" : "case.txt"}));
    const downloads = [];
    await page.route("**/api/admin/cases/case1/indictment*", route => {
      const query = new URL(route.request().url()).searchParams;
      if (!query.has("download")) return route.fulfill({json:{documents,version:"1"}});
      const id = query.get("document");
      downloads.push(id);
      return route.fulfill({body:texts[id]});
    });
    await page.locator("#active-case").dispatchEvent("cases-loaded");
    await page.click("#defense-inventory");
    await page.click("#defense-analyze");
    await page.waitForFunction(()=>document.querySelector("#parse-input").value.includes("SUÇLAMA 2"));
    assert.deepEqual(downloads,documents.map(doc=>doc.id));
    for (const action of [undefined,"1","2"]) {
      const scan = calls.filter(c=>c.charge?.action===action);
      assert.ok(scan.length>1);
      assert.deepEqual(scan.flatMap(c=>c.defense),["test"]);
      assert.equal(scan.flatMap((c,i)=>action && i ? c.indictment.slice(0,-1) : c.indictment).join(""),texts.join(""));
    }
    assert.match(await page.inputValue("#parse-input"), /Müdafii.*"test"/);
    assert.equal(await page.inputValue("#profile-form [name=summary]"), "");
    await select("two");
    assert.equal(await page.inputValue("#parse-input"), "");
    assert.match(await page.locator("#defense-stored").textContent(), /case.txt/);
  } finally { await browser.close(); }
});
