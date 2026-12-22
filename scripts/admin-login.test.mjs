import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { caseStorage, indictmentStore } from "../case-indictments.mjs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");

test("150 MiB case document: bounded uploads, ordered download and complete removal", async () => {
  const files = new Map();
  const ok = data => ({data});
  const archive = indictmentStore({
    listBuckets:()=>ok([{id:"davatakibi-indictments",public:false}]),
    from:()=>({
      list:()=>ok(files.has("cases/test.json") ? [{name:"test.json"}] : []),
      upload:(key,data)=>{ files.set(key,new Blob([data])); return ok(true); },
      download:key=>ok(files.get(key)),
      remove:keys=>{ keys.forEach(key=>files.delete(key)); return ok(true); }
    })
  });
  const step = 25*1024*1024;
  const total = 6*step;
  const send = (i,size,token)=>archive.putPart({id:"test"},"test.pdf",Buffer.alloc(step,i),"new",
    "bytes "+(i*step)+"-"+((i+1)*step-1)+"/"+size,token);
  assert.equal((await send(0,total+1)).status,413);
  let result = await send(0,total);
  assert.equal((await send(2,total,result.token)).status,409);
  for (let i=1;i<6;i++) {
    assert.equal(result.status,202);
    assert.equal(await archive.get("test"),null);
    result = await send(i,total,result.token);
  }
  assert.equal(result.status,204);
  const {version,documents} = await archive.get("test");
  assert.equal(documents[0].size,total);
  let offset = 0;
  for await (const chunk of await archive.get("test",true,version)) {
    for (let i=0;i<chunk.length;i++) {
      if (chunk[i] !== Math.floor((offset+i)/step)) assert.fail("Incorrect byte order");
    }
    offset += chunk.length;
  }
  assert.equal(offset,total);
  await archive.removeDocument("test",documents[0].id,version);
  assert.deepEqual([...files.keys()],["cases/test.json"]);
});

test("one admin login survives reload; signed-out access redirects", {timeout:30000}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "admin-session-"));
  const password = randomUUID();
  const files = new Map();
  let bucket;
  const storage = createServer(async (req,res) => {
    const path = req.url.split("?")[0].replace("/storage/v1/","");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    res.setHeader("Content-Type","application/json");
    if (path === "bucket") {
      if (req.method === "GET") return res.end(JSON.stringify(bucket ? [bucket] : []));
      bucket = JSON.parse(body);
      return res.end("{}");
    }
    if (path.startsWith("object/list/")) return res.end(JSON.stringify([...files.keys()]
      .filter(k=>k.startsWith("cases/")).map(k=>({name:k.slice(6)}))));
    if (req.method === "DELETE") {
      for (const target of JSON.parse(body).prefixes) files.delete(target);
      return res.end("[]");
    }
    const key = path.split("davatakibi-indictments/")[1];
    if (req.method === "POST") {
      files.set(key,body);
      return res.end("{}");
    }
    if (!files.has(key)) res.statusCode = 404;
    res.end(files.get(key));
  });
  await new Promise(resolve=>storage.listen(0,"127.0.0.1",resolve));
  t.after(()=>storage.close());
  const server = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    cwd, env: { PATH:process.env.PATH, HOST:"127.0.0.1", PORT:"39871",
      SUPABASE_URL:"http://127.0.0.1:"+storage.address().port, SUPABASE_SERVICE_ROLE_KEY:"storage-fixture",
      ADMIN_USER:"tester", ADMIN_PASSWORD:password, AUTH_SECRET:randomUUID() }
  });
  t.after(async () => {
    server.kill();
    await rm(cwd,{recursive:true,force:true});
  });
  server.stderr.pipe(process.stderr);
  await new Promise((resolve,reject) => {
    server.once("exit",()=>reject(Error("Server stopped")));
    server.stdout.on("data",data=>{ if (String(data).includes("Server running")) resolve(); });
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE });
  t.after(()=>browser.close());
  const origin = "http://127.0.0.1:39871";
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route("**/*", route=>route.request().url().startsWith(origin+"/") ? route.continue() : route.abort());
  let submissions = 0;
  page.on("request", r=>{ if (r.url() === origin+"/api/login") submissions++; });
  await page.goto(origin+"/admin/index.html");
  assert.equal(page.url(),origin+"/admin/login.html");
  await page.fill("[name=username]","tester");
  await page.fill("[name=password]",password);
  await page.click("#login-form button");
  await page.waitForURL(origin+"/admin/index.html");
  for (const reload of [false,true]) {
    if (reload) await page.reload();
    assert.equal(await page.locator("#login-form").count(),0);
    await page.click('[data-tab="profiles"]');
    await page.waitForSelector("#defense-start");
    assert.equal(await page.isVisible("#defense-inventory"),false);
    await page.click("#defense-openai summary");
    await page.waitForSelector("#defense-inventory");
  }
  assert.equal(submissions,1);
  await page.click('[data-tab="cases"]');
  for (const field of ["title","courtName","caseNumber"]) await page.fill("#case-form [name="+field+"]","Test");
  const fixture = (name,text)=>({name,mimeType:"text/plain",buffer:Buffer.from(text)});
  await page.setInputFiles("#case-indictment",[fixture("örnek.txt","Örnek"),fixture("ek.txt","Ek")]);
  await page.setInputFiles("#case-indictment",fixture("son.txt","Son"));
  const response = page.waitForResponse(r=>r.request().method()==="PUT" && r.url().includes("/indictment"));
  await page.click("#case-upload");
  assert.equal((await response).status(),204);
  assert.equal(bucket.public,false);
  await page.waitForFunction(()=>document.querySelectorAll("#case-saved-documents .document-row").length===3);
  await page.locator("#case-saved-documents").getByText("Görüntüle").first().click();
  await page.waitForFunction(()=>document.querySelector("#case-preview-body").textContent==="Örnek");
  await page.click("#case-preview-close");
  await page.waitForFunction(()=>document.querySelector("#defense-stored").textContent.includes("örnek.txt"));
  await page.reload();
  await page.click('[data-tab="profiles"]');
  await page.waitForFunction(()=>document.querySelector("#defense-stored").textContent.includes("örnek.txt"));
  const id = await page.inputValue("#active-case");
  const endpoint = origin+"/api/admin/cases/"+id+"/indictment";
  const {version,documents} = await (await page.request.get(endpoint)).json();
  assert.deepEqual(documents.map(doc=>doc.name),["örnek.txt","ek.txt","son.txt"]);
  const content = await page.request.get(endpoint+"?download=1&document="+documents[0].id,{headers:{"If-Match":version}});
  assert.equal(await content.text(),"Örnek");
  const archive = indictmentStore(caseStorage("http://127.0.0.1:"+storage.address().port,"storage-fixture"));
  assert.equal(await archive.put({id},"duplicate.txt",Buffer.from("Ek"),version),version);
  assert.equal((await archive.get(id)).documents.length,3);
  const restored = [];
  await archive.restore(new Set(), (row,key)=>restored.push([row.title,key]));
  assert.deepEqual(restored,[["Test",id]]);
  await archive.restore(new Set([id]),()=>assert.fail("Existing case overwritten"));
  assert.equal(await archive.put({id},"other.txt",Buffer.from("other"),"new"),false);
  const legacy = {record:{id:"legacy"},version:"v1",name:"original.txt",file:"documents/legacy/v1"};
  files.set("cases/legacy.json",Buffer.from(JSON.stringify(legacy)));
  files.set(legacy.file,Buffer.from("original"));
  const next = await archive.put(legacy.record,"extra.txt",Buffer.from("extra"),"v1");
  assert.deepEqual((await archive.get("legacy")).documents.map(doc=>doc.name),["original.txt","extra.txt"]);
  assert.equal(await (await archive.get("legacy",true,next,"v1")).text(),"original");
  assert.equal(await archive.get("legacy",true,next,documents[0].id),null);
  await page.click('[data-tab="cases"]');
  await page.locator("#case-list .list-item").filter({hasText:"Test"}).getByRole("button",{name:"Belgeler",exact:true}).click();
  await page.waitForFunction(()=>document.querySelectorAll("#case-saved-documents .document-row").length===3);
  await page.evaluate(()=>{
    const dataTransfer = new DataTransfer();
    for (const name of ["four.txt","five.txt"]) dataTransfer.items.add(new File([name],name));
    document.getElementById("case-drop").dispatchEvent(new DragEvent("drop",{dataTransfer}));
  });
  await page.click("#case-upload");
  await page.waitForFunction(()=>document.querySelectorAll("#case-saved-documents .document-row").length===5);
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#case-saved-documents").getByText("Sil",{exact:true}).nth(1).click();
  await page.waitForFunction(()=>document.querySelectorAll("#case-saved-documents .document-row").length===4);
  assert.deepEqual((await archive.get(id)).documents.map(d=>d.name),["örnek.txt","son.txt","four.txt","five.txt"]);
  assert.equal(files.has("documents/"+id+"/"+documents[1].id),false);
  assert.equal(await archive.removeDocument(id,documents[0].id,version),false);
  bucket.public = true;
  await assert.rejects(archive.get(id), /Private storage required/);
  await page.context().clearCookies();
  assert.equal((await page.request.get(endpoint)).status(),401);
  await page.reload();
  assert.equal(page.url(),origin+"/admin/login.html");
});
