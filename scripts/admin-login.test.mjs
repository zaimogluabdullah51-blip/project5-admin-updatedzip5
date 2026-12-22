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
    await page.waitForSelector("#defense-inventory");
  }
  assert.equal(submissions,1);
  await page.click('[data-tab="cases"]');
  for (const field of ["title","courtName","caseNumber"]) await page.fill("#case-form [name="+field+"]","Test");
  await page.setInputFiles("#case-indictment",{name:"örnek.txt",mimeType:"text/plain",buffer:Buffer.from("Örnek")});
  const response = page.waitForResponse(r=>r.request().method()==="PUT" && r.url().includes("/indictment"));
  await page.click("#case-submit-btn");
  assert.equal((await response).status(),204);
  assert.equal(bucket.public,false);
  await page.waitForFunction(()=>document.querySelector("#defense-stored").textContent.includes("örnek.txt"));
  await page.reload();
  await page.click('[data-tab="profiles"]');
  await page.waitForFunction(()=>document.querySelector("#defense-stored").textContent.includes("örnek.txt"));
  const id = await page.inputValue("#active-case");
  const endpoint = origin+"/api/admin/cases/"+id+"/indictment";
  const {version} = await (await page.request.get(endpoint)).json();
  const content = await page.request.get(endpoint+"?download=1",{headers:{"If-Match":version}});
  assert.equal(await content.text(),"Örnek");
  const archive = indictmentStore(caseStorage("http://127.0.0.1:"+storage.address().port,"storage-fixture"));
  const restored = [];
  await archive.restore(new Set(), (row,key)=>restored.push([row.title,key]));
  assert.deepEqual(restored,[["Test",id]]);
  await archive.restore(new Set([id]),()=>assert.fail("Existing case overwritten"));
  assert.equal(await archive.put({id},"other.txt",Buffer.from("other"),"new"),false);
  bucket.public = true;
  await assert.rejects(archive.get(id), /Private storage required/);
  await page.context().clearCookies();
  assert.equal((await page.request.get(endpoint)).status(),401);
  await page.reload();
  assert.equal(page.url(),origin+"/admin/login.html");
});
