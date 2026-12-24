import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { splitPosts, postSize, intent } from "../public/admin/share.mjs";

test("Premium draft boundaries, exact content, Unicode and oversized actions",()=>{
  assert.deepEqual(splitPosts("  "),[]);
  const full="ş".repeat(25000);
  assert.deepEqual(splitPosts(full),[full]);
  assert.equal(intent(full),null);
  const tiny="İstanbul & İzmir #1\n%";
  assert.equal(new URL(intent(tiny)).searchParams.get("text"),tiny);
  const first="👤 SANIK: Örnek\n\n🚨 SUÇLAMA 1: A\n"+"i".repeat(15000);
  const second="🚨 SUÇLAMA 2: B\n"+"b".repeat(14000);
  const parts=splitPosts(first+"\n\n"+second);
  assert.deepEqual(parts,["1/2\n\n"+first+"\n\n","2/2\n\n"+second]);
  for(const raw of [full+"x","👩‍⚖️".repeat(6000),"İddia ve deliller. ".repeat(4200)]){
    const posts=splitPosts(raw);
    assert.ok(posts.every(p=>postSize(p)<=25000));
    assert.equal(posts.map(p=>p.slice(p.indexOf("\n\n")+2)).join(""),raw);
  }
});
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");

test("generated profile fields, save feedback and retry without duplicate creation", async t=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const writes=[],errors=[];
  page.on("pageerror",err=>errors.push(err.message));
  let fail=true;
  await page.route("**/*",async route=>{
    const request=route.request(), path=new URL(request.url()).pathname;
    if(path.startsWith("/api/")){
      if(request.method()==="GET")return route.fulfill({json:path==="/api/cases"?[{id:"a",title:"Test"}]:[]});
      writes.push([request.method(),path]);
      if(fail && path==="/api/actions")return route.fulfill({status:500,json:{}});
      return route.fulfill({json:{id:"p"}});
    }
    if(!/^\/(admin\/(index.html|admin.js|profile-law.js|admin.css|share.mjs|defense.mjs|analysis-text.mjs|notebook-prompts.mjs)|timeline.js)$/.test(path))return route.abort();
    return route.fulfill({path:new URL("../public"+path,import.meta.url).pathname});
  });
  await page.goto("https://test.invalid/admin/index.html");
  await page.click('[data-tab="profiles"]');
  const form=page.locator("#profile-form");
  await form.locator("[name=name]").fill("Erhan Karaal");
  const text="👤 SANIK: Erhan Karaal, İstanbul Büyükşehir Belediyesi iştiraki Kültür A.Ş. bünyesinde Mali İşler Müdürü olarak görev yapmış olup, örnek.\n⚖️ SAVCILIK SUÇLAMALARI:\nSavcılık, örnek.\n🚨 SUÇLAMA 1: Test\nEYLEM: Eylem 62\nTCK: TCK 1\nİDDİA: test";
  await page.fill("#parse-input",text);
  await page.locator("#parse-input").evaluate(el=>el.dataset.generated="true");
  await page.click("#parse-btn");
  assert.equal(await form.locator("[name=organization]").inputValue(),"Kültür A.Ş.");
  assert.equal(await form.locator("[name=title]").inputValue(),"Mali İşler Müdürü");
  await form.locator("[name=title]").fill("Elle girildi");
  await page.click("#parse-btn");
  assert.equal(await form.locator("[name=title]").inputValue(),"Elle girildi");
  await page.click("#profile-submit");
  await page.waitForSelector('#profile-save-status[data-state="warning"]');
  assert.match(await page.textContent("#profile-save-status"),/Eylem 62/);
  fail=false;
  await page.click("#profile-submit");
  await page.waitForSelector('#profile-save-status[data-state="success"]');
  assert.match(await page.textContent("#profile-save-status"),/1 eylem kaydedildi/);
  assert.equal(await page.inputValue("#parse-input"),text);
  assert.equal(writes.filter(([m,p])=>m==="POST"&&p==="/api/people").length,1);
  assert.ok(writes.some(([m,p])=>m==="PUT"&&p==="/api/people/p"));
  const before=writes.length;
  await page.evaluate(()=>{
    window.open=()=>({location:{replace:url=>window.target=url}});
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async s=>{window.copied=s;}}});
  });
  await page.click("#profile-share");
  assert.equal(await page.evaluate(()=>window.target),intent(text));
  await page.click("#share-close");
  const long=text.repeat(100);
  await page.fill("#parse-input",long);
  await page.click("#profile-share");
  assert.equal(await page.evaluate(()=>window.target),"https://x.com/compose/post");
  assert.equal(await page.evaluate(()=>window.copied),long);
  await page.click("#share-close");
  await page.fill("#parse-input",long.repeat(2));
  await page.click("#profile-share");
  await page.selectOption("#share-part","1");
  await page.click("#share-open");
  assert.equal(await page.evaluate(()=>window.copied),splitPosts(long.repeat(2))[1]);
  assert.equal(writes.length,before);
  assert.deepEqual(errors,[]);
});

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
