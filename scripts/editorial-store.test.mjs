import test from "node:test";
import assert from "node:assert/strict";
import sqlite3 from "sqlite3";
import { gzipSync } from "node:zlib";
import { editorialStore } from "../editorial-store.mjs";

test("restart, concurrent saves, stale writer and storage outage", async () => {
  const tables = ["cases", "people", "actions", "case_people", "officials", "case_officials", "eylem_summaries"];
  const data = Object.fromEntries(tables.map(name => [name, []]));
  let head = { revision: 1, payload: gzipSync(JSON.stringify(data)).toString("base64") };
  let offline = false;
  async function request(url, opts) {
    if (offline) return new Response("", { status: 503 });
    if (!opts.body) return Response.json([head]);
    const next = JSON.parse(opts.body);
    if (next.revision !== head.revision + 1) return new Response("", { status: 409 });
    head = next;
    return new Response("");
  }
  async function start() {
    const db = new sqlite3.Database(":memory:");
    const all = (s, params = []) => new Promise((resolve, reject) =>
      db.all(s, params, (err, rows) => err ? reject(err) : resolve(rows)));
    for (const table of [...tables, "profile_sources"]) await all("CREATE TABLE " + table + " (id TEXT PRIMARY KEY)");
    const store = editorialStore({ all, run: all, key: "test", url: "test", request });
    await store.restore();
    const save = store.wrap(async (id, res) => {
      await all("INSERT INTO people VALUES (?)", [id]);
      await all("INSERT INTO profile_sources VALUES (?)", [id + "\n\nÖzgün metin"]);
      res.status(201).json({id});
    });
    return {
      write: async id => {
        let status;
        await save(id, { status(code) { status = code; return this; }, json() {} });
        return status;
      },
      list: () => all("SELECT * FROM people ORDER BY id"),
      sources: () => all("SELECT * FROM profile_sources ORDER BY id")
    };
  }
  const a = await start(), stale = await start();
  assert.deepEqual(await Promise.all([a.write("a"), a.write("b")]), [201, 201]);
  assert.equal(await stale.write("c"), 503);
  assert.deepEqual(await stale.list(), []);
  offline = true;
  assert.equal(await a.write("d"), 503);
  await assert.rejects(start);
  offline = false;
  assert.deepEqual(await a.list(), [{id:"a"}, {id:"b"}]);
  assert.deepEqual(await (await start()).list(), await a.list());
  assert.deepEqual(await (await start()).sources(), [{id:"a\n\nÖzgün metin"}, {id:"b\n\nÖzgün metin"}]);
});
