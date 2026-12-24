import { gzipSync, gunzipSync } from "node:zlib";

const tables = ["cases", "people", "case_people", "actions", "officials", "case_officials", "eylem_summaries", "profile_sources"];

export function editorialStore({ all, run, url, key, request = fetch }) {
  let revision;
  let pending = Promise.resolve();
  const endpoint = url + "/rest/v1/editorial_snapshots";
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (!key?.startsWith("sb_secret_")) headers.Authorization = "Bearer " + key;

  async function remote(query, options = {}) {
    if (!url || !key) throw Error("Missing editorial database credentials");
    const response = await request(endpoint + query, {
      headers, signal: AbortSignal.timeout(20000), ...options
    });
    if (!response.ok) throw Error("Editorial persistence HTTP " + response.status);
    return response;
  }

  async function transaction(fn) {
    await run("BEGIN IMMEDIATE");
    try {
      const result = await fn();
      await run("COMMIT");
      return result;
    } catch (error) {
      await run("ROLLBACK");
      throw error;
    }
  }

  async function restore(migrate) {
    const res = await remote("?select=revision,payload&order=revision.desc&limit=1");
    const [row] = await res.json();
    if (!Number.isSafeInteger(row?.revision) || row.revision < 1) throw Error("Missing editorial snapshot");
    const data = JSON.parse(gunzipSync(Buffer.from(row.payload, "base64")));
    if (!Object.hasOwn(data, "profile_sources")) data.profile_sources = [];
    if (!tables.every(t => Array.isArray(data[t]))) throw Error("Incomplete editorial snapshot");
    const changed = migrate?.(data, row.revision);
    await transaction(async () => {
      for (const table of [...tables].reverse()) await run("DELETE FROM " + table);
      for (const table of tables) {
        const columns = (await all("PRAGMA table_info(" + table + ")")).map(c => c.name);
        const sql = "INSERT INTO " + table + " VALUES (" + columns.map(() => "?").join(",") + ")";
        for (const record of data[table]) {
          if (Object.keys(record).some(k => !columns.includes(k))) throw Error("Schema mismatch: " + table);
          await run(sql, columns.map(k => record[k] ?? null));
        }
      }
    });
    revision = row.revision;
    if (changed) await persist();
    console.log("Editorial snapshot restored", revision, data.people.length, data.actions.length);
  }

  async function persist() {
    if (!revision) throw Error("Editorial store not initialized");
    const data = {};
    for (const table of tables) data[table] = await all("SELECT * FROM " + table);
    const payload = gzipSync(JSON.stringify(data)).toString("base64");
    // A unique revision rejects stale writes from an overlapping deployment.
    await remote("", { method: "POST", body: JSON.stringify({ revision: revision + 1, payload }) });
    revision++;
  }

  // The editorial handlers only use status/json. Buffer their answer until the
  // remote insert succeeds, and never acknowledge an uncommitted write.
  function wrap(handler) {
    return (req, res) => {
      const operation = pending.then(async () => {
        let status = 200, body;
        const reply = {
          status(code) { status = code; return this; },
          json(value) { body = value; }
        };
        try {
          await transaction(async () => {
            await handler(req, reply);
            if (status >= 400 || body === undefined) throw Error("Handler rejected write");
            await persist();
          });
        } catch (err) {
          if (status < 400) {
            console.error("Editorial save failed:", err.message);
            status = 503;
            body = { error: "Kalıcı kayıt doğrulanamadı. Listeyi yenileyip kontrol edin." };
          }
        }
        res.status(status).json(body);
      });
      pending = operation.catch(() => {});
      return operation;
    };
  }
  return { restore, wrap };
}
