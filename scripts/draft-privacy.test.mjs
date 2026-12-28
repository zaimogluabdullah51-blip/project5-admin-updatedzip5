import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

test("Only authenticated editorial reads include draft profiles, actions and links", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "court-privacy-"));
  await mkdir(join(cwd, "data"));
  for (const file of ["tck_madde_basliklari_2026-08-26.json", "tck_madde_kirilimlari_2026-08-26.json"]) {
    await copyFile(new URL("../data/" + file, import.meta.url), join(cwd, "data", file));
  }
  const password = randomUUID();
  const port = 30000 + Math.floor(Math.random() * 10000);
  const server = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    cwd, env: { HOST:"127.0.0.1", PORT:String(port), ADMIN_PASSWORD:password, AUTH_SECRET:randomUUID(), NODE_ENV:"production" }
  });
  server.stderr.pipe(process.stderr);
  t.after(async () => {
    if (server.exitCode === null) {
      const done = once(server, "exit");
      server.kill();
      await done;
    }
    await rm(cwd, {recursive:true, force:true});
  });
  const request = (path, opts) => fetch("http://127.0.0.1:" + port + "/api/" + path, opts);
  for (let i = 0; i < 80 && server.exitCode === null; i++) {
    if (await request("health").catch(() => null)) break;
    await delay(100);
  }
  let cookie = "";
  const post = (path, body) => request(path, {method:"POST", headers:{"Content-Type":"application/json", cookie}, body:JSON.stringify(body)});
  const login = await post("login", {username:"admin", password});
  assert.equal(login.status, 200);
  cookie = login.headers.get("set-cookie").split(";")[0];
  const save = async (path, data) => {
    const res = await post(path, data);
    assert.ok(res.ok, path);
    return res.json();
  };
  const {id:caseId} = await save("cases", {title:"Test"});
  const {id:secret} = await save("people", {name:"SecretProfile", is_draft:true, tck_articles:["158"]});
  const ref = {name:"SecretProfile", personId:secret};
  const {id:pub} = await save("people", {name:"PublicProfile", related_profiles:[secret],
    hierarchy:{superiors:[secret]}, accusations:[{title:"Visible", mentionedNames:[ref]}]});
  for (const personId of [secret, pub]) {
    await save("case-people", {caseId, personId});
    await save("actions", {caseId, personId, actionNum:"11", tckCodes:["158"],
      claim:personId === secret ? "SecretClaim" : "PublicClaim", mentioned_names:[ref]});
  }
  const detail = "cases/" + caseId;
  for (const path of ["cases",detail,"people","actions"]) {
    assert.equal((await request("admin/" + path)).status, 401);
    const res = await request("admin/" + path, {headers:{cookie}});
    assert.match(res.headers.get("cache-control"), /no-store/);
    const data = await res.json();
    if (path === "cases") assert.equal(data.find(c => c.id === caseId).defendantCount, 2);
    else assert.ok(JSON.stringify(data).includes(secret));
    if (path === detail) assert.equal(data.actions.length, 2);
  }
  for (const path of ["cases",detail,"people","actions","actions?caseId="+caseId,
    "actions?personId="+secret,"actions?caseId="+caseId+"&personId="+secret,"graph","tck-summary"]) {
    for (const headers of [{}, {cookie}]) {
      const res = await request(path, {headers});
      assert.equal(res.status, 200);
      assert.match(res.headers.get("cache-control"), /no-store/);
      const data = await res.json();
      assert.doesNotMatch(JSON.stringify(data), /SecretProfile|SecretClaim/);
      assert.ok(!JSON.stringify(data).includes(secret));
      if (path === "cases") assert.equal(data.find(c => c.id === caseId).defendantCount, 1);
      if (path === detail) {
        assert.equal(data.people.length, 1);
        assert.equal(data.actions.length, 1);
        assert.equal(data.actions[0].claim, "PublicClaim");
      }
    }
  }
});
