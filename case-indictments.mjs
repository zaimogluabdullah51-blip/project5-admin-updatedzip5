import { StorageClient } from "@supabase/storage-js";
import { createHash, randomUUID } from "node:crypto";

const bucket = "davatakibi-indictments";
const maxSize = 50 * 1024 * 1024;
const validId = /^[a-zA-Z0-9_-]{1,80}$/;

async function value(operation) {
  const { data, error } = await operation;
  if (error) throw error;
  return data;
}

export function caseStorage(url, key) {
  if (!url || !key) return null;
  const headers = { apikey: key };
  if (!key.startsWith("sb_secret_")) headers.Authorization = "Bearer " + key;
  return new StorageClient(url + "/storage/v1", headers, (url, options) =>
    fetch(url, { ...options, signal: AbortSignal.timeout(60000) }));
}

export function indictmentStore(client) {
  async function open(create = false) {
    const buckets = await value(client.listBuckets());
    const found = buckets.find(b => b.id === bucket);
    if (!found) {
      if (!create) return null;
      await value(client.createBucket(bucket, { public: false, fileSizeLimit: maxSize }));
    } else if (found.public !== false) throw Error("Private storage required");
    return client.from(bucket);
  }
  const path = id => "cases/" + id + ".json";
  async function read(store, id) {
    if (!store) return null;
    const files = await value(store.list("cases", { search: id + ".json" }));
    if (!files.some(f => f.name === id + ".json")) return null;
    const blob = await value(store.download(path(id), { cacheNonce: randomUUID() }));
    const entry = JSON.parse(await blob.text());
    // The first release stored a single file directly on the manifest.
    entry.documents ??= [{id:entry.version, name:entry.name, file:entry.file}];
    if (entry.record.id !== id || !entry.documents.every(doc => doc.file.startsWith("documents/" + id + "/"))) throw Error("Case mismatch");
    return entry;
  }
  return {
    async get(id, content = false, version, documentId) {
      const store = await open();
      const entry = await read(store, id);
      if (!entry) return null;
      if (content && version !== entry.version) return null;
      if (content) {
        const doc = !documentId && entry.documents.length === 1 ? entry.documents[0]
          : entry.documents.find(item => item.id === documentId);
        return doc ? value(store.download(doc.file)) : null;
      }
      return { documents:entry.documents.map(({id,name,size}) => ({id,name,size})), version:entry.version };
    },
    async put(record, name, data, previous) {
      const store = await open(true);
      const old = await read(store, record.id);
      if ((old?.version || "new") !== previous) return false;
      const documents = old?.documents || [];
      const digest = createHash("sha256").update(data).digest("hex");
      if (documents.some(doc => doc.digest === digest)) return old.version;
      const version = randomUUID();
      const file = "documents/" + record.id + "/" + version;
      // Publish only after the whole file is durable. A failed upload keeps the previous link.
      await value(store.upload(file, data, { contentType:"application/octet-stream", cacheControl:"0" }));
      documents.push({id:version, name, file, digest, size:data.length});
      const manifest = Buffer.from(JSON.stringify({record, documents, version}));
      await value(store.upload(path(record.id), manifest, { contentType:"application/json", upsert:!!old, cacheControl:"0" }));
      return version;
    },
    async removeDocument(id, documentId, previous) {
      const store = await open();
      const entry = await read(store,id);
      if (!entry || entry.version !== previous) return false;
      const target = entry.documents.find(doc => doc.id === documentId);
      if (!target) return false;
      const write = data => value(store.upload(path(id), Buffer.from(JSON.stringify(data)),
        {contentType:"application/json", upsert:true, cacheControl:"0"}));
      const version = randomUUID();
      // Keep the case snapshot even after the final attachment is removed.
      await write({record:entry.record, version, documents:entry.documents.filter(doc=>doc !== target)});
      try {
        await value(store.remove([target.file]));
      } catch (error) {
        await write(entry);
        throw error;
      }
      return version;
    },
    async remove(id) {
      const store = await open();
      const entry = await read(store, id);
      if (entry) await value(store.remove([...entry.documents.map(doc => doc.file), path(id)]));
    },
    async restore(existing, insert) {
      const store = await open();
      if (!store) return;
      for (let offset = 0; ; offset += 100) {
        const files = await value(store.list("cases", {limit:100, offset}));
        for (const f of files) {
          const id = f.name.replace(/\.json$/, "");
          if (!validId.test(id) || existing.has(id)) continue;
          const entry = await read(store, id);
          if (entry) await insert(entry.record, id);
        }
        if (files.length < 100) break;
      }
    }
  };
}

export function registerIndictments(app, express, auth, storage, findCase) {
  const route = "/api/admin/cases/:id/indictment";
  const writing = new Set();
  app.use(route, auth, async (req,res,next) => {
    res.set("Cache-Control","private, no-store");
    if (!storage) return res.sendStatus(503);
    if (!validId.test(req.params.id)) return res.sendStatus(400);
    try {
      res.locals.record = await findCase(req.params.id);
      if (!res.locals.record) return res.sendStatus(404);
      next();
    } catch { res.sendStatus(503); }
  });
  app.get(route, async (req,res) => {
    try {
      const content = req.query.download === "1";
      const result = await storage.get(req.params.id, content, req.get("If-Match"), req.query.document);
      if (!result) return content ? res.sendStatus(404) : res.json(null);
      if (!content) return res.json(result);
      res.set("X-Content-Type-Options","nosniff").attachment("indictment.bin");
      res.send(Buffer.from(await result.arrayBuffer()));
    } catch { res.sendStatus(503); }
  });
  app.delete(route + "/:documentId", async (req,res) => {
    const {id, documentId} = req.params;
    if (!validId.test(documentId) || !req.get("If-Match")) return res.sendStatus(400);
    if (writing.has(id)) return res.sendStatus(409);
    writing.add(id);
    try {
      const version = await storage.removeDocument(id,documentId,req.get("If-Match"));
      if (!version) return res.sendStatus(409);
      res.set("X-Document-Version",version).sendStatus(204);
    } catch { res.sendStatus(503); }
    finally { writing.delete(id); }
  });
  app.put(route, express.raw({ type:"application/octet-stream", limit:maxSize }), async (req,res) => {
    const { id } = req.params;
    const name = req.query.name;
    if (!Buffer.isBuffer(req.body) || !req.body.length || typeof name !== "string" ||
        name.length > 255 || !/^[^/\\\x00-\x1f]+\.(pdf|docx|txt)$/i.test(name)) return res.sendStatus(400);
    if (writing.has(id)) return res.sendStatus(409);
    writing.add(id);
    try {
      const version = await storage.put(res.locals.record, name, req.body, req.get("If-Match"));
      if (!version) return res.sendStatus(409);
      res.set("X-Document-Version", version).sendStatus(204);
    } catch { res.sendStatus(503); }
    finally { writing.delete(id); }
  });
}
