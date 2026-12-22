import { StorageClient } from "@supabase/storage-js";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const bucket = "davatakibi-indictments";
const maxSize = 50 * 1024 * 1024;
const partSize = 25 * 1024 * 1024;
const maxDocument = 150 * 1024 * 1024;
const partsOf = doc => Array.from({length:doc.parts || 1}, (_, i) => i ? doc.file + "." + i : doc.file);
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
  const pending = new Map();
  async function discard(job) {
    pending.delete(job.id);
    clearTimeout(job.timer);
    await value(job.store.remove(partsOf(job)));
  }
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
    if (entry.record.id !== id || !entry.documents.every(doc => doc.file.startsWith("documents/" + id + "/") &&
      (doc.parts === undefined || (Number.isInteger(doc.parts) && doc.parts >= 1 && doc.parts <= maxDocument/partSize)))) throw Error("Case mismatch");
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
        if (!doc) return null;
        if (!doc.parts) return value(store.download(doc.file));
        return Readable.from((async function* () {
          for (const key of partsOf(doc)) {
            const blob = await value(store.download(key));
            yield* blob.stream();
          }
        })(), {objectMode:false});
      }
      return { documents:entry.documents.map(({id,name,size}) => ({id,name,size})), version:entry.version };
    },
    async putPart(record, name, data, previous, range, token) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      if (!match) return {status:400};
      const [start,end,total] = match.slice(1).map(Number);
      if (total > maxDocument) return {status:413};
      if (total <= maxSize || start >= total || end !== Math.min(start+partSize,total)-1 ||
          data.length !== end-start+1) return {status:400};
      let job = pending.get(token);
      if (start === 0 && !token) {
        const store = await open(true);
        const old = await read(store,record.id);
        if ((old?.version || "new") !== previous) return {status:409};
        const id = randomUUID();
        job = {id,store,name,total,previous,caseId:record.id,hash:createHash("sha256"),
          file:"documents/" + record.id + "/" + id,parts:0};
      }
      if (!job || job.caseId !== record.id || job.previous !== previous || job.name !== name ||
          job.total !== total || start !== job.parts*partSize) return {status:409};
      clearTimeout(job.timer);
      try {
        const key = job.parts ? job.file + "." + job.parts : job.file;
        job.parts++;
        await value(job.store.upload(key,data,{contentType:"application/octet-stream",cacheControl:"0"}));
        job.hash.update(data);
        if (end+1 < total) {
          pending.set(job.id,job);
          job.timer = setTimeout(()=>discard(job).catch(()=>console.warn("Incomplete upload cleanup failed")), 900000);
          job.timer.unref();
          return {status:202,token:job.id};
        }
        pending.delete(job.id);
        // Recheck the manifest after the last part, before publishing the document.
        const old = await read(job.store,record.id);
        const digest = job.hash.digest("hex");
        const documents = old?.documents || [];
        if ((old?.version || "new") !== previous || documents.some(doc=>doc.digest === digest)) {
          await discard(job);
          return old?.version === previous ? {status:204,version:previous} : {status:409};
        }
        documents.push({id:job.id,name,file:job.file,parts:job.parts,digest,size:total});
        const manifest = Buffer.from(JSON.stringify({record,documents,version:job.id}));
        await value(job.store.upload(path(record.id),manifest,{contentType:"application/json",upsert:!!old,cacheControl:"0"}));
        return {status:204,version:job.id};
      } catch (error) {
        // A timed-out manifest write may have succeeded. Never remove published parts.
        if (end+1 < total || !(await read(job.store,record.id))?.documents.some(doc=>doc.id === job.id))
          await discard(job);
        throw error;
      }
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
        await value(store.remove(partsOf(target)));
      } catch (error) {
        await write(entry);
        throw error;
      }
      return version;
    },
    async remove(id) {
      const store = await open();
      const entry = await read(store, id);
      if (entry) await value(store.remove([...entry.documents.flatMap(partsOf), path(id)]));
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
      await pipeline(result instanceof Blob ? result.stream() : result,res);
    } catch { if (!res.headersSent && !res.destroyed) res.sendStatus(503); }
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
      if (req.get("Content-Range")) {
        const part = await storage.putPart(res.locals.record,name,req.body,req.get("If-Match"),
          req.get("Content-Range"),req.get("X-Upload-Id"));
        if (part.token) res.set("X-Upload-Id",part.token);
        if (part.version) res.set("X-Document-Version",part.version);
        return res.sendStatus(part.status);
      }
      const version = await storage.put(res.locals.record, name, req.body, req.get("If-Match"));
      if (!version) return res.sendStatus(409);
      res.set("X-Document-Version", version).sendStatus(204);
    } catch { res.sendStatus(503); }
    finally { writing.delete(id); }
  });
}
