import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");

test("one admin login survives reload; signed-out access redirects", {timeout:30000}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "admin-session-"));
  const password = randomUUID();
  const server = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    cwd, env: { PATH:process.env.PATH, HOST:"127.0.0.1", PORT:"39871",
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
  await page.context().clearCookies();
  await page.reload();
  assert.equal(page.url(),origin+"/admin/login.html");
});
