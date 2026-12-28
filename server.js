import express from "express";
import { editorialStore } from "./editorial-store.mjs";
import { reprocessIbb, resolveMentions } from "./profile-review.mjs";
import { analyzeDefense } from "./defense-analysis.mjs";
import { caseStorage, indictmentStore, registerIndictments } from "./case-indictments.mjs";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
import sqlite3 from "sqlite3";
import zlib from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { openDecisionArchive } from "./decision-remote.mjs";
import { createLegalSearchReader } from "./legal-search-reader.mjs";
import { createLegalSearchV2 } from "./legal-search-v2.mjs";
import { createSearchReleasePolicy } from "./structured-search-release.mjs";
import { all, get, run, init, createCase, updateCase, createPerson, linkPerson, createAction, createOfficial, linkOfficial, upsertEylemSummary, getEylemSummaries } from "./db.js";

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const decisionPython = process.env.LEGAL_DECISION_PYTHON;
const decisionOffsets = process.env.LEGAL_DECISION_OFFSETS || (process.env.RENDER === "true"
  ? path.join(__dirname, "data/decision-offsets.sqlite") : "");
const remoteDecision = decisionOffsets && fs.existsSync(decisionOffsets) ? openDecisionArchive(decisionOffsets) : null;
const decisionTextAvailable = Boolean(remoteDecision || decisionPython);
const runDecisionReader = promisify(execFile);
let decisionReadActive = false;

app.get("/api/legal-index/decision", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!decisionTextAvailable) return res.sendStatus(503);
  const id = req.query.id;
  if (typeof id !== "string" || !/^(?:yargitay|danistay|emsal|aym_bb|aym_norm):[\w.-]{1,128}$/.test(id)) {
    return res.sendStatus(400);
  }
  if (decisionReadActive) return res.set("Retry-After", "2").sendStatus(429);
  decisionReadActive = true;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  try {
    if (remoteDecision) {
      const row = await remoteDecision(id, controller.signal);
      return row ? res.json(row) : res.sendStatus(404);
    }
    const { stdout } = await runDecisionReader(decisionPython, ["scripts/read-decision-text.py", id], {
      cwd: __dirname, timeout: 8000, maxBuffer: 4 * 1024 * 1024, signal: controller.signal,
    });
    const row = JSON.parse(stdout);
    if (row.hf_id !== id || typeof row.text !== "string" || !row.text) return res.sendStatus(502);
    return res.json(row);
  } catch (error) {
    if (!controller.signal.aborted) return res.sendStatus(error.code === 3 ? 404 : 503);
  } finally {
    decisionReadActive = false;
    res.off("close", cancel);
  }
});

app.use(express.json({ limit: "1mb" }));
const searchRelease = createSearchReleasePolicy({
  keywordEnabled: process.env.LEGAL_KEYWORD_SEARCH_ENABLED === "true",
});
app.get(["/api/legal-index/search", "/api/legal-references"], searchRelease.guard);
app.post("/api/deep-search-jobs", searchRelease.guardDeepSearch);

const AUTH_COOKIE = "cc_admin";
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin135";
const AUTH_SECRET = process.env.AUTH_SECRET || "change-this-secret";
const HF_DATASET = "hamzabagirsakci/turkish-court-decisions";
const HF_CONFIG = process.env.HF_DATASET_CONFIG || "all";
const HF_SPLIT = process.env.HF_DATASET_SPLIT || "train";
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_READ_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "";
const SUPABASE_WRITE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const editorial = process.env.RENDER_SERVICE_ID === "srv-d8ue8me7r5hc73fck3n0" || process.env.EDITORIAL_STORE === "supabase"
  ? editorialStore({ all, run, url: SUPABASE_URL, key: SUPABASE_WRITE_KEY }) : null;
const durable = handler => editorial ? editorial.wrap(handler) : handler;
const storageClient = caseStorage(SUPABASE_URL, SUPABASE_WRITE_KEY);
const indictments = storageClient && AUTH_SECRET !== "change-this-secret" && ADMIN_PASSWORD !== "admin135"
  ? indictmentStore(storageClient) : null;
const LOCAL_LEGAL_INDEX_DB_PATH = process.env.LEGAL_INDEX_DB_PATH || path.join(__dirname, "data", "legal-index.sqlite");
const LOCAL_LEGAL_FULLTEXT_DB_PATH = process.env.LEGAL_FULLTEXT_DB_PATH
  || process.env.LEGAL_INDEX_FULLTEXT_DB_PATH
  || path.join(__dirname, "data", "legal-index-fulltext.sqlite");
const LOCAL_LEGAL_INDEX_ENABLED = String(process.env.LEGAL_INDEX_ENABLED || "true").toLowerCase() !== "false";
const localLegalTextReader = createLegalSearchReader(LOCAL_LEGAL_INDEX_DB_PATH, LOCAL_LEGAL_FULLTEXT_DB_PATH);
const LOCAL_LEGAL_INDEX_SUPABASE_FALLBACK = String(process.env.LEGAL_INDEX_SUPABASE_FALLBACK || "").toLowerCase() === "true";
const DEEP_SEARCH_PAGE_SIZE = Math.min(Math.max(parseInt(process.env.DEEP_SEARCH_PAGE_SIZE, 10) || 25, 1), 100);
const DEEP_SEARCH_MAX_PAGES = Math.min(Math.max(parseInt(process.env.DEEP_SEARCH_MAX_PAGES, 10) || 3, 1), 20);
const DEEP_SEARCH_MAX_RETRIES = Math.min(Math.max(parseInt(process.env.DEEP_SEARCH_MAX_RETRIES, 10) || 1, 1), 50);
const DEEP_SEARCH_RETRY_SECONDS = Math.min(Math.max(parseInt(process.env.DEEP_SEARCH_RETRY_SECONDS, 10) || 300, 30), 3600);
const DEEP_SEARCH_WORKER_ENABLED = String(process.env.DEEP_SEARCH_WORKER_ENABLED || "").toLowerCase() === "true";
let deepSearchWorkerRunning = false;

const LAW_REGISTRY = {
  IIK: {
    law_no: "2004",
    law_code: "2004",
    name: "İcra ve İflas Kanunu",
    aliases: ["İİK", "IIK", "İcra ve İflas Kanunu", "İcra ve İflas Yasası", "İcra İflas Kanunu", "İcra İflas Yasası"]
  },
  TEBL: {
    law_no: "7201",
    law_code: "7201",
    name: "Tebligat Kanunu",
    aliases: ["Tebligat Kanunu", "Tebligat Yasası"]
  },
  IS_1475: {
    law_no: "1475",
    law_code: "IS",
    name: "Mülga İş Kanunu",
    aliases: ["1475 sayılı İş Kanunu", "1475 sayılı İş Yasası", "Mülga İş Kanunu", "Eski İş Kanunu"]
  },
  IS_4857: {
    law_no: "4857",
    law_code: "IS",
    name: "İş Kanunu",
    aliases: ["İş Kanunu", "İş Yasası", "4857 sayılı İş Kanunu", "4857 sayılı İş Yasası"]
  },
  IS_MAHKEMELERI: {
    law_no: "5521",
    law_code: "5521",
    name: "İş Mahkemeleri Kanunu",
    aliases: ["İş Mahkemeleri Kanunu", "İş Mahkemeleri Yasası"]
  },
  BK: {
    law_no: "818",
    law_code: "BK",
    name: "Borçlar Kanunu",
    aliases: ["BK", "B.K.", "Borçlar Kanunu", "Borçlar Yasası"]
  },
  TBK: {
    law_no: "6098",
    law_code: "6098",
    name: "Türk Borçlar Kanunu",
    aliases: ["TBK", "T.B.K.", "Türk Borçlar Kanunu", "6098 sayılı Türk Borçlar Kanunu"]
  },
  MK: {
    law_no: "743",
    law_code: "MK",
    name: "Mülga Medeni Kanun",
    aliases: ["MK", "M.K."]
  },
  TTK: {
    law_no: "6762",
    law_code: "TTK",
    name: "Mülga Türk Ticaret Kanunu",
    aliases: ["TTK", "T.T.K.", "Türk Ticaret Kanunu", "Ticaret Kanunu"]
  },
  SSK: {
    law_no: "506",
    law_code: "506",
    name: "Sosyal Sigortalar Kanunu",
    aliases: ["SSK", "S.S.K.", "Sosyal Sigortalar Kanunu"]
  },
  KAMULASTIRMA: {
    law_no: "2942",
    law_code: "2942",
    name: "Kamulaştırma Kanunu",
    aliases: ["Kamulaştırma Kanunu", "Kamulaştırma Yasası"]
  },
  ORMAN: {
    law_no: "6831",
    law_code: "6831",
    name: "Orman Kanunu",
    aliases: ["Orman Kanunu", "Orman Yasası"]
  },
  VAKIFLAR: {
    law_no: "2762",
    law_code: "2762",
    name: "Vakıflar Kanunu",
    aliases: ["Vakıflar Kanunu", "Vakıflar Yasası"]
  },
  COCUK_KORUMA: {
    law_no: "5395",
    law_code: "5395",
    name: "Çocuk Koruma Kanunu",
    aliases: ["Çocuk Koruma Kanunu", "Çocuk Koruma Yasası"]
  },
  YARGITAY: {
    law_no: "2797",
    law_code: "2797",
    name: "Yargıtay Kanunu",
    aliases: ["Yargıtay Kanunu", "Yargıtay Yasası", "Yargıtay K."]
  },
  HARCLAR: {
    law_no: "492",
    law_code: "492",
    name: "Harçlar Kanunu",
    aliases: ["Harçlar Kanunu", "Harçlar Yasası"]
  },
  AVUKATLIK: {
    law_no: "1136",
    law_code: "1136",
    name: "Avukatlık Kanunu",
    aliases: ["Avukatlık Kanunu", "Avukatlık Yasası"]
  },
  IMAR: {
    law_no: "3194",
    law_code: "3194",
    name: "İmar Kanunu",
    aliases: ["İmar Kanunu", "İmar Yasası"]
  },
  KADASTRO: {
    law_no: "3402",
    law_code: "3402",
    name: "Kadastro Kanunu",
    aliases: ["Kadastro Kanunu", "Kadastro Yasası"]
  },
  KAT_MULKIYETI: {
    law_no: "634",
    law_code: "634",
    name: "Kat Mülkiyeti Kanunu",
    aliases: ["Kat Mülkiyeti Kanunu", "Kat Mülkiyeti Yasası"]
  },
  MEDENI: {
    law_no: "4721",
    law_code: "4721",
    name: "Türk Medeni Kanunu",
    aliases: ["TMY", "T.M.Y.", "Türk Medeni Kanunu", "Türk Medeni Yasası", "Türk Medenî Kanunu", "Türk Medenî Yasası", "Medeni Kanun", "Medeni Kanunu", "Medeni Yasa", "Medeni Yasası", "Medenî Kanun", "Medenî Kanunu", "Medenî Yasa", "Medenî Yasası"]
  },
  TRAFIK: {
    law_no: "2918",
    law_code: "2918",
    name: "Karayolları Trafik Kanunu",
    aliases: ["KTK", "K.T.K.", "Karayolları Trafik Kanunu", "Trafik Kanunu"]
  },
  SIGORTACILIK: {
    law_no: "5684",
    law_code: "5684",
    name: "Sigortacılık Kanunu",
    aliases: ["Sigortacılık Kanunu", "5684 sayılı Sigortacılık Kanunu"]
  },
  MERA: {
    law_no: "4342",
    law_code: "4342",
    name: "Mera Kanunu",
    aliases: ["Mera Kanunu"]
  },
  NOTERLIK: {
    law_no: "1512",
    law_code: "1512",
    name: "Noterlik Kanunu",
    aliases: ["Noterlik Kanunu"]
  },
  TUKETICI: {
    law_no: "4077",
    law_code: "4077",
    name: "Tüketicinin Korunması Hakkında Kanun",
    aliases: ["Tüketicinin Korunması Hakkındaki Kanun", "Tüketicinin Korunması Hakkında Kanun", "Tüketici Kanunu", "Tüketici Yasası"]
  },
  ANAYASA: {
    law_no: "2709",
    law_code: "AY",
    name: "Türkiye Cumhuriyeti Anayasası",
    aliases: ["Anayasa", "Anayasanın", "Anayasa'nın", "Anayasa’nın", "Cumhuriyeti Anayasası", "Türkiye Cumhuriyeti Anayasası"]
  },
  TCK: {
    law_no: "5237",
    law_code: "TCK",
    name: "Türk Ceza Kanunu",
    aliases: ["TCK", "Türk Ceza Kanunu", "5237 sayılı TCK", "5237 sayılı Türk Ceza Kanunu", "5237 sayılı Kanun", "5237 sayılı Yasa"]
  },
  "765TCK": {
    law_no: "765",
    law_code: "765TCK",
    name: "Mülga Türk Ceza Kanunu",
    aliases: ["TCY", "Türk Ceza Yasası", "765 sayılı TCK", "765 sayılı Türk Ceza Kanunu", "765 sayılı Türk Ceza Yasası", "765 sayılı Kanun", "765 sayılı Yasa"]
  },
  CMK: {
    law_no: "5271",
    law_code: "CMK",
    name: "Ceza Muhakemesi Kanunu",
    aliases: ["CMK", "CYY", "Ceza Muhakemesi Kanunu", "Ceza Yargılaması Yasası", "5271 sayılı CMK", "5271 sayılı CYY", "5271 sayılı Ceza Muhakemesi Kanunu", "5271 sayılı Kanun", "5271 sayılı Yasa"]
  },
  CMK_YURURLUK: {
    law_no: "5320",
    law_code: "5320",
    name: "Ceza Muhakemesi Kanununun Yürürlük ve Uygulama Şekli Hakkında Kanun",
    aliases: [
      "Ceza Muhakemesi Kanununun Yürürlük ve Uygulama Şekli Hakkında Kanun",
      "Ceza Muhakemesi Kanununun Yürürlüğü ve Uygulama Şekli Hakkında Kanun"
    ]
  },
  CMUK: {
    law_no: "1412",
    law_code: "CMUK",
    name: "Ceza Muhakemeleri Usulü Kanunu",
    aliases: ["CMUK", "CMUY", "CYUY", "Ceza Muhakemeleri Usulü Kanunu", "Ceza Muhakemeleri Usulü Yasası", "Ceza Yargılama Usulü Yasası", "1412 sayılı CMUK", "1412 sayılı CMUY", "1412 sayılı CYUY", "1412 sayılı Ceza Muhakemeleri Usulü Kanunu", "1412 sayılı Kanun", "1412 sayılı Yasa"]
  },
  HUMK: {
    law_no: "1086",
    law_code: "HUMK",
    name: "Mülga Hukuk Usulü Muhakemeleri Kanunu",
    aliases: ["HUMK", "HUMY", "HYUY", "Hukuk Usulü Muhakemeleri Kanunu", "Hukuk Usulü Muhakemeleri Yasası", "Hukuk Usulü Muhakemelerin Kanunu", "Hukuk Usulü Muhakameleri Kanunu", "Hukuk Yargılama Usulü Yasası", "1086 sayılı HUMK", "1086 sayılı Hukuk Usulü Muhakemeleri Kanunu", "1086 sayılı Kanun", "1086 sayılı Yasa"]
  },
  HMK: {
    law_no: "6100",
    law_code: "HMK",
    name: "Hukuk Muhakemeleri Kanunu",
    aliases: ["HMK", "Hukuk Muhakemeleri Kanunu", "6100 sayılı HMK", "6100 sayılı Hukuk Muhakemeleri Kanunu", "6100 sayılı Kanun", "6100 sayılı Yasa"]
  },
  IYUK: {
    law_no: "2577",
    law_code: "IYUK",
    name: "İdari Yargılama Usulü Kanunu",
    aliases: ["İYUK", "IYUK", "İdari Yargılama Usulü Kanunu", "2577 sayılı İYUK", "2577 sayılı İdari Yargılama Usulü Kanunu", "2577 sayılı Kanun", "2577 sayılı Yasa"]
  },
  MOHUK: {
    law_no: "2675",
    law_code: "MOHUK",
    name: "Milletlerarası Özel Hukuk ve Usul Hukuku Hakkında Kanun",
    aliases: ["MÖHUK", "MOHUK", "Milletlerarası Özel Hukuk ve Usul Hukuku Hakkında Kanun", "2675 sayılı MÖHUK", "2675 sayılı Kanun"]
  },
  INF: {
    law_no: "5275",
    law_code: "INF",
    name: "Ceza ve Güvenlik Tedbirlerinin İnfazı Hakkında Kanun",
    aliases: ["İnfaz Kanunu", "CGTİHK", "5275 sayılı Kanun", "5275 sayılı Yasa", "5275 sayılı İnfaz Kanunu"]
  },
  TMK: {
    law_no: "3713",
    law_code: "TMK",
    name: "Terörle Mücadele Kanunu",
    aliases: ["TMK", "Terörle Mücadele Kanunu", "3713 sayılı Kanun", "3713 sayılı Yasa", "3713 sayılı Terörle Mücadele Kanunu"]
  },
  SILAH: {
    law_no: "6136",
    law_code: "SILAH",
    name: "Ateşli Silahlar ve Bıçaklar ile Diğer Aletler Hakkında Kanun",
    aliases: ["6136", "6136 sayılı Kanun", "6136 sayılı Yasa", "Ateşli Silahlar Kanunu"]
  },
  KACAK: {
    law_no: "5607",
    law_code: "KACAK",
    name: "Kaçakçılıkla Mücadele Kanunu",
    aliases: ["5607", "5607 sayılı Kanun", "5607 sayılı Yasa", "Kaçakçılıkla Mücadele Kanunu"]
  },
  VUK: {
    law_no: "213",
    law_code: "VUK",
    name: "Vergi Usul Kanunu",
    aliases: ["VUK", "Vergi Usul Kanunu", "213 sayılı Kanun", "213 sayılı Yasa"]
  }
};

const LAW_BY_NO = Object.values(LAW_REGISTRY).reduce((acc, law) => {
  acc[law.law_no] = law;
  return acc;
}, {});
// 2004 is also a common case-number year, so never infer this law from 2004/N alone.
const KNOWN_LAW_NOS = Object.keys(LAW_BY_NO).filter(no => no !== "2004");
const LEGAL_CODE_PATTERN = ["TCK", "TCY", "CMK", "CMUK", "CMUY", "CYUY", "CYY", "HUMK", "HUMUK", "HMUK", "HUMY", "HYUY", "HMK", "IYUK", "MÖHUK", "MOHUK", "TKHK", "TMK", "TMY", "VUK", "TTK", "SSK", "IIK", "TBK", "KTK", "BK", "MK", "CGTIHK", "INF"]
  .map(code => code.split("").map(c => c === "I" ? "[Iİıi]" : c).join("\\.?\\s*")).join("|");
const LAW_NO_PATTERN = "[0-9lIİı]{3,4}";
const LAW_NUMBER_QUALIFIER_PATTERN = "(?:S\\.?|say[ıi]l[ıi]|\\.{2,})";
const LAW_BOUNDARY_QUALIFIER_PATTERN = "(?:S\\.?|say[ıi]l[ıi]|\\.{2,}(?!\\.)(?!\\s*(?:madde|maddesi|maddesinin|maddesinde|maddeleri)))";
const LAW_AMENDMENT_JOIN_PATTERN = "['’]?(?:LA|LE|YLA|YLE|\\s+İLE|\\s+ILE)";
const ARTICLE_NUM_PATTERN = "(?:\\d|l(?=\\d)|(?<=\\d)l){1,4}";
const ARTICLE_PATH_PATTERN = `${ARTICLE_NUM_PATTERN}(?:(?:\\/|-)[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?`;
const LAW_TITLE_PATTERN = "(?:(?!\\b\\d{3,4}\\s*(?:S\\.?|say[ıi]l[ıi]))[A-ZÇĞİÖŞÜÂÎÛa-zçğıöşüâîû0-9\\s.,'’()\\/-]){0,180}?(?:KANUN\\s+HÜKMÜNDE\\s+KARARNAME(?:Sİ)?|KARARNAME(?:Sİ)?|KANUNU|KANANU|KANUN|YASA|NİZAMNAME|TÜZÜK|TÜZÜĞÜ)";

function parseCookies(header) {
  if (!header) return {};
  return header.split(";").reduce((acc, part) => {
    const [key, ...rest] = part.trim().split("=");
    acc[key] = decodeURIComponent(rest.join("="));
    return acc;
  }, {});
}

function signToken(value) {
  const signature = crypto
    .createHmac("sha256", AUTH_SECRET)
    .update(value)
    .digest("hex");
  return `${value}.${signature}`;
}

function verifyToken(token) {
  if (!token) return false;
  const [value, signature] = token.split(".");
  if (value !== "admin" || !/^[a-f0-9]{64}$/.test(signature || "")) return false;
  const expected = crypto
    .createHmac("sha256", AUTH_SECRET)
    .update(value)
    .digest("hex");
  return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function isAuthed(req) {
  if (!adminConfigured()) return false;
  try {
    return verifyToken(parseCookies(req.headers.cookie || "")[AUTH_COOKIE]);
  } catch {
    return false;
  }
}

function adminConfigured() {
  return !(process.env.RENDER_SERVICE_ID || process.env.RENDER === "true" || process.env.NODE_ENV === "production")
    || (AUTH_SECRET !== "change-this-secret" && ADMIN_PASSWORD !== "admin135");
}

function requireAuthApi(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: "Unauthorized" });
}

function requireAuthPage(req, res, next) {
  const publicAdmin = new Set(["/login.html", "/login.js", "/admin.css"]);
  if (publicAdmin.has(req.path)) return next();
  if (isAuthed(req)) return next();
  res.redirect("/admin/login.html");
}

function parseJsonField(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch (err) {
    return fallback;
  }
}

function normalizeTckCode(value) {
  const parsed = parseArticlePath(String(value || "").replace(/^TCK\s*/i, ""));
  if (!parsed) {
    return String(value || "")
      .trim()
      .replace(/^TCK\s*/i, "")
      .replace(/\/(\d+)\./g, "/$1-")
      .replace(/\s+/g, "")
      .toUpperCase();
  }
  return formatArticlePath(parsed);
}

function rootTckCode(value) {
  const normalized = normalizeTckCode(value);
  const match = normalized.match(/^(\d+)/);
  return match ? match[1] : normalized;
}

async function getDefinedTckCodeSet() {
  const rows = await all("SELECT code FROM tck_definitions");
  return new Set(rows.map((row) => normalizeTckCode(row.code)).filter(Boolean));
}

function filterKnownTckCodes(values, definedSet) {
  if (!Array.isArray(values) || !definedSet || definedSet.size === 0) return [];
  const seen = new Set();
  const out = [];
  for (const raw of values) {
    const code = normalizeTckCode(raw);
    if (!code || (!definedSet.has(code) && !definedSet.has(rootTckCode(code))) || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

function mapLegalReference(row) {
  return {
    ...row,
    detected_law_refs: parseJsonField(row.detected_law_refs, []),
    detected_tck_codes: parseJsonField(row.detected_tck_codes, [])
  };
}

function likeNeedle(value) {
  return `%${String(value || "").replace(/[%_]/g, "").trim()}%`;
}

function isSupabaseReadEnabled() {
  return Boolean(SUPABASE_URL && SUPABASE_READ_KEY);
}

function isSupabaseWriteEnabled() {
  return Boolean(SUPABASE_URL && SUPABASE_WRITE_KEY);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isRetryableSupabaseRestError(status, detail) {
  return [429, 500, 502, 503, 504, 522, 524].includes(Number(status)) &&
    /PGRST002|schema cache|Retrying|timeout|ETIMEDOUT|ECONNRESET|fetch failed/i.test(String(detail || ""));
}

let supabaseCircuitOpenUntil = 0;
let supabaseCircuitReason = "";

function openSupabaseCircuit(status, detail) {
  const holdMs = Math.min(Math.max(parseInt(process.env.SUPABASE_CIRCUIT_BREAKER_MS, 10) || 120000, 10000), 900000);
  supabaseCircuitOpenUntil = Date.now() + holdMs;
  supabaseCircuitReason = `Supabase request failed (${status}): ${String(detail || "").slice(0, 240)}`;
}

async function supabaseRest(pathname, options = {}) {
  if (options.write === true && process.env.ALLOW_LEGACY_CORPUS_IMPORT !== "true"
      && /^\/(court_decisions|legal_citations)(?:\?|$)/.test(pathname)) {
    throw new Error("Legacy corpus writes are disabled; rebuild uses legal_search v2");
  }
  const write = options.write === true;
  const key = write ? SUPABASE_WRITE_KEY : SUPABASE_READ_KEY;
  if (!SUPABASE_URL || !key) throw new Error("Supabase environment variables are not configured.");
  if (Date.now() < supabaseCircuitOpenUntil) {
    const waitSeconds = Math.ceil((supabaseCircuitOpenUntil - Date.now()) / 1000);
    throw new Error(`Supabase temporarily throttled for ${waitSeconds}s after transient failures. ${supabaseCircuitReason}`);
  }
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...(options.headers || {})
  };
  const url = `${SUPABASE_URL}/rest/v1${pathname}`;
  const retryEnv = parseInt(process.env.SUPABASE_REST_RETRIES ?? "0", 10);
  const maxRetries = Math.min(Math.max(Number.isFinite(retryEnv) ? retryEnv : 0, 0), 8);
  const retryBaseMs = Math.min(Math.max(parseInt(process.env.SUPABASE_REST_RETRY_MS, 10) || 1200, 250), 10000);
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const response = await fetch(url, {
      method: options.method || "GET",
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    if (response.ok) {
      supabaseCircuitOpenUntil = 0;
      supabaseCircuitReason = "";
      if (response.status === 204) return null;
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    }
    const detail = await response.text().catch(() => "");
    if (attempt < maxRetries && isRetryableSupabaseRestError(response.status, detail)) {
      openSupabaseCircuit(response.status, detail);
      await sleep(retryBaseMs * (attempt + 1));
      continue;
    }
    if (isRetryableSupabaseRestError(response.status, detail)) openSupabaseCircuit(response.status, detail);
    throw new Error(`Supabase request failed (${response.status}): ${detail}`);
  }
  throw new Error("Supabase request failed.");
}

async function deleteSupabaseCitationAuditsForDecisions(decisionIds) {
  const ids = Array.from(new Set((decisionIds || [])
    .map((id) => String(id || "").trim())
    .filter(Boolean)));
  if (!ids.length) return 0;

  const params = new URLSearchParams();
  params.set("decision_id", `in.(${ids.join(",")})`);
  params.set("audit_method", "eq.hf_tag_vs_rule_parser_v1");
  await supabaseRest(`/legal_citations?${params.toString()}`, {
    method: "DELETE",
    write: true,
    headers: { Prefer: "return=minimal" }
  });
  return ids.length;
}

function postgrestSearchText(value) {
  return String(value || "").replace(/[(),*]/g, " ").replace(/\s+/g, " ").trim();
}

function supabaseLegalRefOrFilter(legalRef) {
  const canonical = canonicalLegalRef(legalRef);
  if (!canonical) return "";
  const ref = normalizeLegalRef(legalRef);
  const compact = ref?.law_no && ref?.article ? `${ref.law_no}/${formatArticlePath(ref)}` : "";
  const legacyCanonical = ref?.law_no && ref?.article ? `${ref.law_no}:*:${ref.article}${ref.paragraph ? `:${ref.paragraph}` : ""}${ref.subparagraph ? `:${ref.subparagraph}` : ""}` : "";
  return `(${[
    `canonical_ref.ilike.*${canonical}*`,
    `raw_reference.ilike.*${labelLegalRef(legalRef)}*`,
    compact ? `raw_reference.ilike.*${compact}*` : "",
    legacyCanonical ? `canonical_ref.ilike.*${legacyCanonical}*` : ""
  ].filter(Boolean).join(",")})`;
}

function mapSupabaseCitation(row) {
  const decision = row.court_decisions || {};
  const ref = normalizeLegalRef(row);
  const tckCode = ref?.law_no === "5237" && ref?.law_code === "TCK" ? formatArticlePath(ref) : "";
  return {
    id: row.id,
    hf_id: row.hf_id || decision.hf_id || "",
    source: decision.source || "",
    document_id: decision.document_id || "",
    court: decision.court || "",
    esas_no: decision.esas_no || "",
    karar_no: decision.karar_no || "",
    karar_tarihi: decision.karar_tarihi || "",
    year: Number(decision.year || 0),
    month: Number(decision.month || 0),
    text_len: Number(decision.text_len || 0),
    masked_count: Number(decision.masked_count || 0),
    raw_sha256: decision.raw_sha256 || "",
    detected_law_refs: Array.from(new Set([
      row.canonical_ref,
      labelLegalRef(ref),
      row.raw_reference
    ].filter(Boolean))),
    detected_tck_codes: tckCode ? Array.from(new Set([tckCode, ref.article].filter(Boolean))) : [],
    short_preview: row.context || decision.short_preview || "",
    indexed_level: "supabase_legal_citation",
    created_at: row.created_at || decision.created_at || ""
  };
}

let localLegalIndexDb = null;
let localLegalFulltextAttached = false;
let localLegalFulltextAttachPromise = null;

function isLocalLegalIndexEnabled() {
  return LOCAL_LEGAL_INDEX_ENABLED && fs.existsSync(LOCAL_LEGAL_INDEX_DB_PATH);
}

function getLocalLegalIndexDb() {
  if (!isLocalLegalIndexEnabled()) return null;
  if (!localLegalIndexDb) {
    localLegalIndexDb = new sqlite3.Database(LOCAL_LEGAL_INDEX_DB_PATH, sqlite3.OPEN_READONLY);
  }
  return localLegalIndexDb;
}

function ensureLocalLegalFulltextAttached() {
  const db = getLocalLegalIndexDb();
  if (!db || !fs.existsSync(LOCAL_LEGAL_FULLTEXT_DB_PATH)) return Promise.resolve(false);
  if (localLegalFulltextAttached) return Promise.resolve(true);
  if (!localLegalFulltextAttachPromise) {
    localLegalFulltextAttachPromise = new Promise((resolve, reject) => {
      db.run("ATTACH DATABASE ? AS legal_fulltext", [LOCAL_LEGAL_FULLTEXT_DB_PATH], (err) => {
        if (err) {
          localLegalFulltextAttachPromise = null;
          reject(err);
          return;
        }
        localLegalFulltextAttached = true;
        resolve(true);
      });
    });
  }
  return localLegalFulltextAttachPromise;
}

function localLegalIndexAll(sql, params = []) {
  const db = getLocalLegalIndexDb();
  if (!db) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows || []);
    });
  });
}

function localLegalIndexGet(sql, params = []) {
  const db = getLocalLegalIndexDb();
  if (!db) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row || null);
    });
  });
}

async function getLocalLegalFulltextStatus() {
  if (!fs.existsSync(LOCAL_LEGAL_FULLTEXT_DB_PATH)) {
    return { exists: false, ready: false, path: LOCAL_LEGAL_FULLTEXT_DB_PATH, meta: {} };
  }
  try {
    const attached = await ensureLocalLegalFulltextAttached();
    if (!attached) return { exists: true, ready: false, path: LOCAL_LEGAL_FULLTEXT_DB_PATH, meta: {} };
    const rows = await localLegalIndexAll(
      "SELECT key, value FROM legal_fulltext.legal_index_fulltext_meta ORDER BY key"
    );
    const meta = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    const indexedRows = Number(meta.rows_indexed || 0);
    const sourceRows = Number(meta.source_rows || 0);
    return {
      exists: true,
      ready: meta.status === "ready" && meta.complete === "1" && indexedRows > 0 && indexedRows === sourceRows,
      path: LOCAL_LEGAL_FULLTEXT_DB_PATH,
      rows: indexedRows,
      meta
    };
  } catch (error) {
    return {
      exists: true,
      ready: false,
      path: LOCAL_LEGAL_FULLTEXT_DB_PATH,
      meta: {},
      error: error.message || String(error)
    };
  }
}

function buildLocalPreviewFtsQuery(value) {
  const tokens = String(value || "")
    .normalize("NFKC")
    .toLocaleLowerCase("tr-TR")
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((token) => token.length >= 2)
    .slice(0, 10) || [];
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" AND ");
}

function fulltextQueryTokens(value) {
  return String(value || "")
    .normalize("NFKC")
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((token) => token.length >= 2)
    .slice(0, 10) || [];
}

function makeFulltextMatchExcerpt(text, query, maxLength = 520) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const lower = clean.toLocaleLowerCase("tr-TR");
  const phrase = String(query || "").trim().toLocaleLowerCase("tr-TR");
  let matchIndex = phrase ? lower.indexOf(phrase) : -1;
  if (matchIndex < 0) {
    const positions = fulltextQueryTokens(query)
      .map((token) => lower.indexOf(token.toLocaleLowerCase("tr-TR")))
      .filter((position) => position >= 0);
    matchIndex = positions.length ? Math.min(...positions) : 0;
  }
  const start = Math.max(0, matchIndex - Math.floor(maxLength * 0.3));
  const excerpt = clean.slice(start, start + maxLength);
  return `${start > 0 ? "..." : ""}${excerpt}${start + maxLength < clean.length ? "..." : ""}`;
}

function decodeFulltextContentChunk(payload, expectedRows) {
  const decoded = zlib.inflateSync(payload);
  const rows = [];
  let offset = 0;
  while (offset + 4 <= decoded.length && rows.length < expectedRows) {
    const length = decoded.readUInt32LE(offset);
    offset += 4;
    if (offset + length > decoded.length) throw new Error("Full-text content chunk is truncated.");
    rows.push(decoded.toString("utf8", offset, offset + length));
    offset += length;
  }
  if (rows.length !== expectedRows || offset !== decoded.length) {
    throw new Error("Full-text content chunk row count mismatch.");
  }
  return rows;
}

async function attachFulltextMatchPreviews(rows, query, fulltextStatus) {
  const meta = fulltextStatus?.meta || {};
  if (
    !rows.length
    || meta.content_status !== "ready"
    || meta.content_complete !== "1"
    || meta.content_compression !== "zlib"
    || meta.content_encoding !== "utf8_length_prefix_v1"
  ) return rows;

  const chunkSize = Number(meta.content_chunk_size || 0);
  const startOffset = Number(meta.start_offset || 0);
  if (!Number.isInteger(chunkSize) || chunkSize < 1) return rows;

  const chunkIds = Array.from(new Set(rows
    .map((row) => Number(row.fulltext_rowid || 0))
    .filter((rowid) => rowid > startOffset)
    .map((rowid) => Math.floor((rowid - startOffset - 1) / chunkSize))));
  if (!chunkIds.length) return rows;

  const placeholders = chunkIds.map(() => "?").join(",");
  const chunks = await localLegalIndexAll(
    `SELECT chunk_id, first_rowid, row_count, payload
     FROM legal_fulltext.legal_index_fulltext_content
     WHERE chunk_id IN (${placeholders})`,
    chunkIds
  );
  const contentByRowid = new Map();
  for (const chunk of chunks) {
    const decodedRows = decodeFulltextContentChunk(chunk.payload, Number(chunk.row_count || 0));
    decodedRows.forEach((text, index) => {
      contentByRowid.set(Number(chunk.first_rowid) + index, text);
    });
  }

  return rows.map((row) => ({
    ...row,
    match_preview: makeFulltextMatchExcerpt(contentByRowid.get(Number(row.fulltext_rowid)) || "", query)
  }));
}

function mapLocalLegalIndexCitation(row) {
  const ref = normalizeLegalRef(row);
  const tckCode = ref?.law_no === "5237" && ref?.law_code === "TCK" ? formatArticlePath(ref) : "";
  return {
    id: `local:${row.citation_id || row.id || row.hf_id}`,
    hf_id: row.hf_id || "",
    source: row.source || "",
    document_id: row.document_id || "",
    court: row.court || "",
    esas_no: row.esas_no || "",
    karar_no: row.karar_no || "",
    karar_tarihi: row.karar_tarihi || "",
    year: Number(row.year || 0),
    month: Number(row.month || 0),
    text_len: Number(row.text_len || 0),
    masked_count: Number(row.masked_count || 0),
    raw_sha256: row.raw_sha256 || "",
    detected_law_refs: Array.from(new Set([
      row.canonical_ref,
      labelLegalRef(ref),
      row.raw_reference
    ].filter(Boolean))),
    detected_tck_codes: tckCode ? Array.from(new Set([tckCode, ref.article].filter(Boolean))) : [],
    short_preview: row.context || row.short_preview || "",
    indexed_level: "local_legal_index",
    created_at: row.indexed_at || ""
  };
}

async function fetchLocalLegalReferences({ legalRef, query, limit }) {
  if (!isLocalLegalIndexEnabled()) return [];
  const maxRows = Math.min(Math.max(Number(limit) || 6, 1), 250);
  const where = [];
  const params = [];
  const ref = normalizeLegalRef(legalRef);
  const canonical = canonicalLegalRef(ref);

  if (canonical) {
    const label = labelLegalRef(ref);
    const compact = ref?.law_no && ref?.article ? `${ref.law_no}/${formatArticlePath(ref)}` : "";
    where.push(`(
      c.canonical_ref = ?
      OR c.canonical_ref LIKE ?
      OR c.raw_reference LIKE ?
      ${compact ? "OR c.raw_reference LIKE ?" : ""}
    )`);
    params.push(canonical, `${canonical}:%`, likeNeedle(label));
    if (compact) params.push(likeNeedle(compact));
  }

  const q = String(query || "").trim();
  if (q) {
    const needle = likeNeedle(q);
    where.push(`(
      d.court LIKE ?
      OR d.esas_no LIKE ?
      OR d.karar_no LIKE ?
      OR d.short_preview LIKE ?
      OR c.raw_reference LIKE ?
      OR c.canonical_ref LIKE ?
    )`);
    params.push(needle, needle, needle, needle, needle, needle);
  }

  if (!where.length) return [];

  const rows = await localLegalIndexAll(
    `SELECT
       c.id AS citation_id,
       c.hf_id,
       c.law_no,
       c.law_code,
       c.law_name,
       c.article,
       c.paragraph,
       c.subparagraph,
       c.canonical_ref,
       c.raw_reference,
       c.context,
       c.indexed_at,
       d.source,
       d.document_id,
       d.court,
       d.esas_no,
       d.karar_no,
       d.karar_tarihi,
       d.year,
       d.month,
       d.text_len,
       d.masked_count,
       d.raw_sha256,
       d.short_preview
     FROM legal_index_citations c
     JOIN legal_index_decisions d ON d.hf_id = c.hf_id
     WHERE ${where.join(" AND ")}
     ORDER BY d.karar_tarihi DESC, d.year DESC, c.id DESC
     LIMIT ?`,
    [...params, maxRows]
  );

  return rows.map(mapLocalLegalIndexCitation);
}

async function getLocalLegalIndexStatus() {
  const exists = fs.existsSync(LOCAL_LEGAL_INDEX_DB_PATH);
  if (!exists) {
    return {
      enabled: LOCAL_LEGAL_INDEX_ENABLED,
      exists: false,
      path: LOCAL_LEGAL_INDEX_DB_PATH
    };
  }
  const [decisionStats, citationStats, taggedStats, metaRows] = await Promise.all([
    localLegalIndexGet("SELECT count(*) AS n FROM legal_index_decisions"),
    localLegalIndexGet("SELECT count(*) AS n FROM legal_index_citations"),
    localLegalIndexGet("SELECT count(*) AS n FROM legal_index_decisions WHERE citation_count > 0"),
    localLegalIndexAll("SELECT key, value FROM legal_index_meta ORDER BY key")
  ]);
  return {
    enabled: LOCAL_LEGAL_INDEX_ENABLED,
    exists: true,
    path: LOCAL_LEGAL_INDEX_DB_PATH,
    decisions: Number(decisionStats?.n || 0),
    citations: Number(citationStats?.n || 0),
    tagged_decisions: Number(taggedStats?.n || 0),
    meta: Object.fromEntries((metaRows || []).map((row) => [row.key, row.value]))
  };
}

async function fetchSupabaseLegalReferences({ legalRef, query, limit }) {
  if (!isSupabaseReadEnabled()) return [];
  const params = new URLSearchParams();
  params.set(
    "select",
    "id,hf_id,law_no,law_code,law_name,article,paragraph,subparagraph,canonical_ref,raw_reference,context,position,created_at,court_decisions(id,hf_id,source,document_id,court,esas_no,karar_no,karar_tarihi,year,month,text_len,masked_count,raw_sha256,short_preview,created_at)"
  );
  params.set("limit", String(Math.min(Math.max(Number(limit) || 6, 1), 250)));
  params.set("order", "created_at.desc");

  if (legalRef) {
    const filter = supabaseLegalRefOrFilter(legalRef);
    if (filter) params.set("or", filter);
  } else if (query) {
    const q = postgrestSearchText(query);
    if (q) params.set("or", `(context.ilike.*${q}*,raw_reference.ilike.*${q}*,canonical_ref.ilike.*${q}*)`);
  }

  const rows = await supabaseRest(`/legal_citations?${params.toString()}`);
  const mapped = Array.isArray(rows) ? rows.map(mapSupabaseCitation) : [];
  if (!legalRef) return mapped;
  const canonical = canonicalLegalRef(legalRef);
  return mapped.filter((row) => {
    const refs = Array.isArray(row.detected_law_refs) ? row.detected_law_refs : [];
    return refs.some((item) => {
      const value = String(item || "").toUpperCase();
      return value === canonical || value.startsWith(`${canonical}:`) || value.includes(canonical);
    });
  });
}

async function fetchSupabaseProblemHfIds({ limit = 10000, flag = "", order = "oldest" } = {}) {
  if (!isSupabaseReadEnabled()) {
    throw new Error("Supabase read key is not configured.");
  }
  const maxIds = Math.min(Math.max(Number(limit) || 10000, 1), 50000);
  const pageSize = 1000;
  const ids = new Set();
  const flagCounts = {};
  let citationRowsScanned = 0;

  for (let from = 0; from < maxIds * 5 && ids.size < maxIds; from += pageSize) {
    const params = new URLSearchParams();
    params.set("select", "hf_id,conflict_flags,quality_status,audited_at");
    params.set("quality_status", "in.(needs_review,conflict)");
    params.set("audited_at", "not.is.null");
    params.set("order", order === "newest" ? "audited_at.desc" : "audited_at.asc");
    params.set("limit", String(pageSize));
    if (flag) {
      params.set("conflict_flags", `cs.${JSON.stringify([flag])}`);
    }
    const rows = await supabaseRest(`/legal_citations?${params.toString()}`, {
      headers: { Range: `${from}-${from + pageSize - 1}` }
    });
    if (!Array.isArray(rows) || !rows.length) break;
    citationRowsScanned += rows.length;
    rows.forEach((row) => {
      if (row?.hf_id) ids.add(row.hf_id);
      const flags = Array.isArray(row?.conflict_flags) ? row.conflict_flags : [];
      flags.forEach((item) => {
        const key = String(item || "").trim();
        if (key) flagCounts[key] = (flagCounts[key] || 0) + 1;
      });
    });
  }

  return {
    hf_ids: Array.from(ids).slice(0, maxIds),
    citation_rows_scanned: citationRowsScanned,
    flag_counts: flagCounts
  };
}

async function fetchSupabaseProblemCitations({ limit = 200, flag = "", order = "oldest", hfId = "" } = {}) {
  if (!isSupabaseReadEnabled()) {
    throw new Error("Supabase read key is not configured.");
  }
  const maxRows = Math.min(Math.max(Number(limit) || 200, 1), 5000);
  const params = new URLSearchParams();
  params.set(
    "select",
    "id,hf_id,law_no,law_code,law_name,article,paragraph,subparagraph,canonical_ref,raw_reference,context,source_method,confidence,quality_status,conflict_flags,audit_method,audited_at,created_at,court_decisions(hf_id,source,document_id,court,esas_no,karar_no,karar_tarihi,year,month,text_len,short_preview)"
  );
  params.set("quality_status", "in.(needs_review,conflict)");
  params.set("audited_at", "not.is.null");
  params.set("audit_method", "eq.hf_tag_vs_rule_parser_v1");
  params.set("order", order === "newest" ? "audited_at.desc" : "audited_at.asc");
  params.set("limit", String(maxRows));
  if (flag) {
    params.set("conflict_flags", `cs.${JSON.stringify([flag])}`);
  }
  if (hfId) {
    params.set("hf_id", `eq.${hfId}`);
  }

  const rows = await supabaseRest(`/legal_citations?${params.toString()}`);
  return Array.isArray(rows) ? rows : [];
}

function chunkItems(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

async function fetchSupabaseCitedDecisionIds(decisionIds) {
  const ids = Array.from(new Set((decisionIds || [])
    .map((id) => String(id || "").trim())
    .filter(Boolean)));
  const citedIds = new Set();
  if (!ids.length) return citedIds;

  for (const batch of chunkItems(ids, 150)) {
    const params = new URLSearchParams();
    params.set("select", "decision_id");
    params.set("decision_id", `in.(${batch.join(",")})`);
    params.set("limit", "10000");
    const rows = await supabaseRest(`/legal_citations?${params.toString()}`);
    if (!Array.isArray(rows)) continue;
    rows.forEach((row) => {
      if (row?.decision_id) citedIds.add(row.decision_id);
    });
  }

  return citedIds;
}

async function fetchSupabaseZeroCitationDecisions({ limit = 5000, offset = 0, scanLimit = 50000, order = "oldest" } = {}) {
  if (!isSupabaseReadEnabled()) {
    throw new Error("Supabase read key is not configured.");
  }
  const maxRows = Math.min(Math.max(Number(limit) || 5000, 1), 50000);
  const startOffset = Math.max(Number(offset) || 0, 0);
  const maxScan = Math.min(Math.max(Number(scanLimit) || Math.max(maxRows * 10, 1000), 1), 500000);
  const pageSize = Math.min(Math.max(Math.min(maxRows, 1000), 100), 1000);
  const rows = [];
  let decisionsScanned = 0;
  let nextOffset = startOffset;

  for (let from = startOffset; decisionsScanned < maxScan && rows.length < maxRows; from += pageSize) {
    const params = new URLSearchParams();
    params.set(
      "select",
      "id,hf_id,source,document_id,court,esas_no,karar_no,karar_tarihi,year,month,text_len,masked_count,raw_sha256,short_preview,indexed_at,created_at"
    );
    params.set("hf_id", "not.is.null");
    params.set("order", order === "newest" ? "id.desc" : "id.asc");
    params.set("limit", String(pageSize));

    const page = await supabaseRest(`/court_decisions?${params.toString()}`, {
      headers: { Range: `${from}-${from + pageSize - 1}` }
    });
    if (!Array.isArray(page) || !page.length) break;

    decisionsScanned += page.length;
    nextOffset = from + page.length;
    const citedDecisionIds = await fetchSupabaseCitedDecisionIds(page.map((row) => row.id));
    page.forEach((row) => {
      if (!row?.id || citedDecisionIds.has(row.id) || rows.length >= maxRows) return;
      rows.push(row);
    });
    if (page.length < pageSize) break;
  }

  return {
    rows,
    hf_ids: rows.map((row) => row.hf_id).filter(Boolean),
    decisions_scanned: decisionsScanned,
    start_offset: startOffset,
    next_offset: nextOffset
  };
}

function mergeLegalReferences(primary, secondary, limit) {
  const seen = new Set();
  const merged = [];
  [...(primary || []), ...(secondary || [])].forEach((row) => {
    const key = row.hf_id || row.id;
    if (!key || seen.has(key)) return;
    seen.add(key);
    merged.push(row);
  });
  return merged.slice(0, limit);
}

function mapDeepSearchJob(row) {
  if (!row) return null;
  return {
    ...row,
    query_plan: parseJsonField(row.query_plan, []),
    progress_percent: Number(row.progress_percent || 0),
    estimated_seconds: Number(row.estimated_seconds || 0),
    matched_count: Number(row.matched_count || 0),
    retry_count: Number(row.retry_count || 0)
  };
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeLawNoToken(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const normalized = raw.replace(/[lIİı]/g, "1");
  if (!/[0-9]/.test(raw) || !/^\d{3,4}$/.test(normalized)) return "";
  return normalized;
}

function lawByNo(lawNo) {
  const normalized = normalizeLawNoToken(lawNo);
  if (LAW_BY_NO[normalized]) return LAW_BY_NO[normalized];
  if (!normalized) return null;
  return {
    law_no: normalized,
    law_code: normalized,
    name: `${normalized} sayılı Kanun`,
    aliases: [normalized, `${normalized} sayılı Kanun`, `${normalized} sayılı Yasa`]
  };
}

function lawByCode(rawCode, lawNoHint = "") {
  const token = String(rawCode || "")
    .trim()
    .replace(/[.\s]/g, "")
    .replace(/İ/g, "I")
    .replace(/[İI]NFAZ/i, "INF")
    .replace(/İYUK|IYUK/i, "IYUK")
    .replace(/CMUY|CYUY|CMUK/i, "CMUK")
    .replace(/CYY/i, "CMK")
    .replace(/HUMUK|HMUK|HUMY|HYUY/i, "HUMK")
    .replace(/MÖHUK|MOHUK/i, "MOHUK")
    .replace(/TKHK/i, "TUKETICI")
    .replace(/TCY/i, "765TCK")
    .replace(/CGTİHK|CGTIHK/i, "INF")
    .toUpperCase();
  if (token === "IK" || token === "IIY") return LAW_REGISTRY.IIK;
  if (token === "KTK") return LAW_REGISTRY.TRAFIK;
  if (token === "TMY") return LAW_REGISTRY.MEDENI;
  if (lawNoHint && lawByNo(lawNoHint)?.law_code) return lawByNo(lawNoHint);
  if (token === "TCK") return LAW_REGISTRY.TCK;
  if (LAW_REGISTRY[token]) return LAW_REGISTRY[token];
  return null;
}

function lawByTextMarker(marker, lawNoHint = "") {
  const text = String(marker || "")
    .toLocaleUpperCase("tr-TR")
    .replace(/\bKANANU\b/gu, "KANUNU")
    .replace(/Î/gu, "İ")
    .replace(/Â/gu, "A")
    .replace(/Û/gu, "U");
  const hint = String(lawNoHint || "").toLocaleUpperCase("tr-TR");
  if (/^\d+$/.test(hint)) return lawByNo(hint);
  const isRepealed = /\bM[ÜU]LGA\b/u.test(hint) || /\bM[ÜU]LGA\b/u.test(text);
  if (/\bTCY\b/.test(text) || text.includes("TÜRK CEZA YASA")) return LAW_REGISTRY["765TCK"];
  if (text.includes("TÜRK CEZA") || /\bTCK\b/.test(text)) return isRepealed ? LAW_REGISTRY["765TCK"] : LAW_REGISTRY.TCK;
  if (text.includes("CEZA MUHAKEMES") || text.includes("CEZA YARGILAMASI") || /\bCMK\b/.test(text) || /\bCYY\b/.test(text)) return LAW_REGISTRY.CMK;
  if (text.includes("CEZA MUHAKEMELERİ USUL") || text.includes("CEZA MUHAKEMELERI USUL") || text.includes("CEZA YARGILAMA USUL") || /\bCMUK\b/.test(text) || /\bCMUY\b/.test(text) || /\bCYUY\b/.test(text)) return LAW_REGISTRY.CMUK;
  if (text.includes("HUKUK USUL") || text.includes("HUKUK YARGILAMA USUL") || /\bHUMK\b/.test(text) || /\bHUMUK\b/.test(text) || /\bHMUK\b/.test(text) || /\bHUMY\b/.test(text) || /\bHYUY\b/.test(text)) return LAW_REGISTRY.HUMK;
  if (text.includes("HUKUK MUHAKEMELER") || /\bHMK\b/.test(text)) return isRepealed ? LAW_REGISTRY.HUMK : LAW_REGISTRY.HMK;
  if (text.includes("İDARİ YARGILAMA") || /\bİYUK\b/.test(text) || /\bIYUK\b/.test(text)) return LAW_REGISTRY.IYUK;
  if (text.includes("MİLLETLERARASI ÖZEL HUKUK") || text.includes("MILLETLERARASI OZEL HUKUK") || /\bMÖHUK\b/.test(text) || /\bMOHUK\b/.test(text)) return LAW_REGISTRY.MOHUK;
  if (text.includes("TÜRK BORÇLAR KANUN") || text.includes("TURK BORCLAR KANUN") || /\bTBK\b/.test(text)) return LAW_REGISTRY.TBK;
  if (text.includes("BORÇLAR KANUN") || text.includes("BORCLAR KANUN") || /\bBK\b/.test(text)) return LAW_REGISTRY.BK;
  if (text.includes("TÜRK TİCARET") || text.includes("TURK TICARET") || text.includes("TİCARET KANUN") || text.includes("TICARET KANUN") || /\bTTK\b/.test(text)) return LAW_REGISTRY.TTK;
  if (text.includes("SOSYAL SİGORTALAR") || text.includes("SOSYAL SIGORTALAR") || /\bSSK\b/.test(text)) return LAW_REGISTRY.SSK;
  if (text.includes("İŞ MAHKEMELERİ KANUN") || text.includes("IS MAHKEMELERI KANUN") || text.includes("İŞ MAHKEMELERİ YASA") || text.includes("IS MAHKEMELERI YASA")) return LAW_REGISTRY.IS_MAHKEMELERI;
  if (text.includes("İŞ KANUN") || text.includes("IS KANUN") || text.includes("İŞ YASA") || text.includes("IS YASA")) return LAW_REGISTRY.IS_4857;
  if (text.includes("KAMULAŞTIRMA KANUN") || text.includes("KAMULASTIRMA KANUN")) return LAW_REGISTRY.KAMULASTIRMA;
  if (text.includes("ORMAN KANUN") || text.includes("ORMAN YASA")) return LAW_REGISTRY.ORMAN;
  if (text.includes("VAKIFLAR KANUN") || text.includes("VAKIFLAR YASA")) return LAW_REGISTRY.VAKIFLAR;
  if (text.includes("ÇOCUK KORUMA KANUN") || text.includes("COCUK KORUMA KANUN") || text.includes("ÇOCUK KORUMA YASA") || text.includes("COCUK KORUMA YASA")) return LAW_REGISTRY.COCUK_KORUMA;
  if (text.includes("YARGITAY KANUN") || text.includes("YARGITAY YASA") || text.includes("YARGITAY K.")) return LAW_REGISTRY.YARGITAY;
  if (text.includes("HARÇLAR KANUN") || text.includes("HARCLAR KANUN") || text.includes("HARÇLAR YASA") || text.includes("HARCLAR YASA")) return LAW_REGISTRY.HARCLAR;
  if (text.includes("AVUKATLIK KANUN") || text.includes("AVUKATLIK YASA")) return LAW_REGISTRY.AVUKATLIK;
  if (text.includes("İMAR KANUN") || text.includes("IMAR KANUN") || text.includes("İMAR YASA") || text.includes("IMAR YASA")) return LAW_REGISTRY.IMAR;
  if (text.includes("KADASTRO KANUN") || text.includes("KADASTRO YASA")) return LAW_REGISTRY.KADASTRO;
  if (text.includes("KAT MÜLKİYETİ KANUN") || text.includes("KAT MULKIYETI KANUN") || text.includes("KAT MÜLKİYETİ YASA") || text.includes("KAT MULKIYETI YASA")) return LAW_REGISTRY.KAT_MULKIYETI;
  if (text.includes("TÜRK MEDENİ") || text.includes("TÜRK MEDENI") || text.includes("MEDENİ KANUN") || text.includes("MEDENI KANUN") || text.includes("MEDENİ YASA") || text.includes("MEDENI YASA") || /\bTMY\b/.test(text)) return LAW_REGISTRY.MEDENI;
  if (text.includes("KARAYOLLARI TRAFİK KANUN") || text.includes("KARAYOLLARI TRAFIK KANUN") || text.includes("TRAFİK KANUN") || text.includes("TRAFIK KANUN") || /\bKTK\b/.test(text)) return LAW_REGISTRY.TRAFIK;
  if (text.includes("SİGORTACILIK KANUN") || text.includes("SIGORTACILIK KANUN")) return LAW_REGISTRY.SIGORTACILIK;
  if (text.includes("MERA KANUN")) return LAW_REGISTRY.MERA;
  if (text.includes("NOTERLİK KANUN") || text.includes("NOTERLIK KANUN")) return LAW_REGISTRY.NOTERLIK;
  if (text.includes("TÜKETİCİNİN KORUNMASI") || text.includes("TUKETICININ KORUNMASI") || text.includes("TÜKETİCİ KANUN") || text.includes("TUKETICI KANUN") || text.includes("TÜKETİCİ YASA") || text.includes("TUKETICI YASA")) return LAW_REGISTRY.TUKETICI;
  if (text.includes("TÜRKİYE CUMHURİYETİ ANAYASASI") || text.includes("TURKIYE CUMHURIYETI ANAYASASI") || /\bANAYASA\b/.test(text)) return LAW_REGISTRY.ANAYASA;
  if (/\bMK\b/.test(text)) return LAW_REGISTRY.MK;
  if (text.includes("TERÖRLE MÜCADELE") || /\bTMK\b/.test(text)) return LAW_REGISTRY.TMK;
  if (text.includes("İNFAZ") || text.includes("GÜVENLİK TEDBİRLER")) return LAW_REGISTRY.INF;
  if (text.includes("VERGİ USUL") || /\bVUK\b/.test(text)) return LAW_REGISTRY.VUK;
  if (text.includes("İCRA İFLAS KANUN") || text.includes("ICRA IFLAS KANUN") || text.includes("İCRA İFLAS YASA") || text.includes("ICRA IFLAS YASA")) return LAW_REGISTRY.IIK;
  if (text.includes("ATEŞLİ SİLAH")) return LAW_REGISTRY.SILAH;
  if (text.includes("KAÇAKÇILIK")) return LAW_REGISTRY.KACAK;
  return null;
}

function inferDecisionDateForLawContext(text) {
  const source = String(text || "");
  const head = source.slice(0, 900);
  const headingYear = head.match(/\b((?:18|19|20)\d{2})\/\d+\s*K\b/u)?.[1];
  if (headingYear) return `${headingYear}-12-31`;

  const matches = Array.from(source.matchAll(/\b(\d{1,2})[./](\d{1,2})[./]((?:18|19|20)\d{2})\b/gu));
  const closing = matches.reverse().find((match) => {
    const after = source.slice(match.index + match[0].length, match.index + match[0].length + 90).toLocaleLowerCase("tr-TR");
    const before = source.slice(Math.max(0, match.index - 120), match.index).toLocaleLowerCase("tr-TR");
    return /karar\s+verildi|oy\s*birliği|oy\s*cokluğu|oy\s*çokluğu/u.test(after)
      || /onanmasina|bozulmasina|reddine|kabulune|düzeltilmesine|duzeltilmesine/u.test(before);
  });
  if (!closing) return "";
  const day = Number(closing[1]);
  const month = Number(closing[2]);
  const year = Number(closing[3]);
  if (!day || !month || !year || month > 12 || day > 31) return "";
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function resolveDetectedLaw(law, marker, parts, text, index) {
  if (law && new RegExp(`\\b${escapeRegExp(law.law_no)}\\s*(?:S\\.?|sayılı)`, "iu").test(String(marker))) return law;
  if (law?.law_code === "TCK") {
    const oldExplicit = /\b765\s*(?:S\.?|sayılı)/iu.test(text);
    const newExplicit = /\b5237\s*(?:S\.?|sayılı)/iu.test(text);
    if (oldExplicit && !newExplicit) return LAW_REGISTRY["765TCK"];
    const markerHasExplicitNewTck = /\b5237\s*(?:S\.?|sayılı)/iu.test(String(marker || ""));
    const decisionDate = inferDecisionDateForLawContext(text);
    if (!newExplicit && !markerHasExplicitNewTck && decisionDate && decisionDate < "2005-06-01") return LAW_REGISTRY["765TCK"];
  }
  if (law?.law_code === "IS") {
    const articleNumber = Number(parts?.article || 0);
    const around = String(text || "")
      .slice(Math.max(0, Number(index || 0) - 140), Number(index || 0) + 220)
      .toLocaleUpperCase("tr-TR");
    if (law.law_no === "1475") return law;
    if (articleNumber === 73) return LAW_REGISTRY.IS_1475;
    const decisionDate = inferDecisionDateForLawContext(text);
    if (decisionDate && decisionDate < "2003-06-10") return LAW_REGISTRY.IS_1475;
    return LAW_REGISTRY.IS_4857;
  }
  const articleNumber = Number(parts?.article || 0);
  const around = String(text || "")
    .slice(Math.max(0, Number(index || 0) - 90), Number(index || 0) + 180)
    .toLocaleUpperCase("tr-TR");
  if (law?.law_no === "4721") {
    const markerText = String(marker || "").toLocaleUpperCase("tr-TR");
    const isGenericCivilName = !markerText.includes("TÜRK MEDENİ") && !markerText.includes("TÜRK MEDENI");
    const looksFormerCivil = /\b(?:ÖNCEKİ|ONCEKI|ESKİ|ESKI|M[ÜU]LGA)\b/u.test(around)
      || /DAVA\s+AÇILDIĞI\s+TARİHTE\s+YÜRÜRLÜKTE|DAVA\s+AÇILDIĞI\s+TARIHTE\s+YURURLUKTE/u.test(around);
    const decisionDate = inferDecisionDateForLawContext(text);
    if (looksFormerCivil || (isGenericCivilName && decisionDate && decisionDate < "2002-01-01")) return LAW_REGISTRY.MK;
    return law;
  }
  if (!law || law.law_code !== "TMK") return law;
  const looksMedeni = articleNumber > 50
    || around.includes("TÜRK MEDENİ")
    || around.includes("TÜRK MEDENI")
    || around.includes("MEDENİ KANUN")
    || around.includes("MEDENI KANUN")
    || around.includes("MİRAS")
    || around.includes("MIRAS")
    || around.includes("BOŞAN")
    || around.includes("BOSAN")
    || around.includes("AİLE")
    || around.includes("AILE")
    || /\bBK\b/u.test(around);
  const looksTerror = around.includes("TERÖR") || around.includes("TEROR");
  if (looksMedeni && !looksTerror) return lawByNo("4721");
  return law;
}

function cleanArticleToken(value) {
  return String(value || "")
    .trim()
    .replace(/[–—]/g, "-")
    .replace(/[()"'“”‘’]/g, "")
    .replace(/([./-])(\d+)\s*\.?\s*cümlesi[a-zçğıöşü]*$/i, "$1$2")
    .replace(/(?<=\d)l|l(?=\d)|(?<=[/.-])l(?=$|[/.-])/g, "1")
    .replace(/^(?:madde|mad\.?|md\.?|m\.?)\s*/i, "")
    .replace(/[,:;]+$/g, "")
    .replace(/\s+/g, "")
    .replace(/[.\/-]?maddesi[a-zçğıöşü]*$/i, "")
    .replace(/[.\/-]?maddeler[a-zçğıöşü]*$/i, "")
    .replace(/[.\/-]?madde[a-zçğıöşü]*$/i, "")
    .replace(/[.\/-]?fıkrası[a-zçğıöşü]*$/i, "")
    .replace(/[.\/-]?fıkra[a-zçğıöşü]*$/i, "")
    .replace(/([A-Za-zÇĞİÖŞÜçğıöşü])\.(\d+)$/u, "$1-$2")
    .replace(/^(\d{1,4})-(?=[A-Za-zÇĞİÖŞÜçğıöşü])/i, "$1/")
    .replace(/\/(\d+)\.(?=[A-Za-zÇĞİÖŞÜçğıöşü0-9])/g, "/$1-")
    .replace(/(\d+)\.(?=[A-Za-zÇĞİÖŞÜçğıöşü])/g, "$1-")
    .replace(/\.$/, "");
}

function romanToArabic(value) {
  const roman = String(value || "").trim().toUpperCase();
  if (!/^[IVXLCDM]+$/.test(roman)) return "";
  const values = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let index = 0; index < roman.length; index += 1) {
    const current = values[roman[index]] || 0;
    const next = values[roman[index + 1]] || 0;
    total += current < next ? -current : current;
  }
  return total > 0 ? String(total) : "";
}

function parseArticleSuffix(value) {
  const suffix = String(value || "").replace(/^[./-]+|[./-]+$/g, "");
  if (!suffix) return { paragraph: "", subparagraph: "" };
  const match = suffix.match(/^([0-9]+|[A-Za-zÇĞİÖŞÜçğıöşü]+)(?:[.\-/]?(.+))?$/u);
  if (!match) return null;
  const first = match[1];
  const rest = String(match[2] || "").replace(/^[.\-/]+|[.\-/]+$/g, "");
  const validSubparagraph = (token) => /^(?:[A-ZÇĞİÖŞÜ](?:-[A-ZÇĞİÖŞÜ]){0,10}|SON|\d{1,4}(?:-\d{1,4})?|[A-ZÇĞİÖŞÜ]-\d{1,4})$/u.test(String(token || "").toLocaleUpperCase("tr-TR"));
  const firstUpper = first.toLocaleUpperCase("tr-TR");
  if ((firstUpper === "İLK" || firstUpper === "ILK") && !rest) return { paragraph: "1", subparagraph: "" };
  if (/^\d+$/u.test(first)) {
    const letterBeforeSon = rest.toLocaleUpperCase("tr-TR").match(/^([A-ZÇĞİÖŞÜ])-SON$/u);
    if (letterBeforeSon) return { paragraph: first, subparagraph: letterBeforeSon[1] };
    if (rest && !validSubparagraph(rest)) return null;
    return { paragraph: first, subparagraph: rest.toUpperCase() };
  }
  if (/^[IVX]+$/iu.test(first)) {
    if (rest && !validSubparagraph(rest)) return null;
    return { paragraph: romanToArabic(first), subparagraph: rest.toUpperCase() };
  }
  const letteredClause = rest
    ? `${firstUpper}-${rest.toLocaleUpperCase("tr-TR")}`
    : firstUpper;
  return validSubparagraph(letteredClause)
    ? { paragraph: "", subparagraph: letteredClause }
    : null;
}

function parseArticlePath(value) {
  const specialArticleMatch = String(value || "")
    .trim()
    .replace(/[–—]/g, "-")
    .toLocaleUpperCase("tr-TR")
    .match(/^(GEÇİCİ|GECICI|EK)(?:\s+MADDE)?[\s-]*(\d{1,4})(?:\s*\/\s*([0-9A-ZÇĞİÖŞÜ]+(?:[-/][0-9A-ZÇĞİÖŞÜ]+)*))?$/u);
  if (specialArticleMatch) {
    const suffix = parseArticleSuffix(specialArticleMatch[3]);
    if (specialArticleMatch[3] && !suffix) return null;
    const articleKind = specialArticleMatch[1] === "EK" ? "EK" : "GEÇİCİ";
    return {
      article: `${articleKind}-${specialArticleMatch[2]}`,
      paragraph: suffix.paragraph,
      subparagraph: suffix.subparagraph,
      articleRangeEnd: ""
    };
  }
  const token = cleanArticleToken(value);
  if (!token) return null;
  const articleRangeMatch = token.match(/^(\d{1,4})-(\d{1,4})$/);
  if (articleRangeMatch) {
    const start = Number(articleRangeMatch[1]);
    const end = Number(articleRangeMatch[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start <= 0 || end <= start || start > 999 || end > 999 || end - start > 20) return null;
    return {
      article: String(start),
      paragraph: "",
      subparagraph: "",
      articleRangeEnd: String(end)
    };
  }
  const match = token.match(/^(\d{1,4})(?:\/(.+))?$/i);
  if (!match) return null;
  const article = match[1];
  if (!article || Number(article) > 9999) return null;
  const suffix = String(match[2] || "").replace(/^[./-]+|[./-]+$/g, "");
  let paragraph = "";
  let subparagraph = "";
  if (suffix) {
    const parsedSuffix = parseArticleSuffix(suffix);
    if (!parsedSuffix) return null;
    paragraph = parsedSuffix.paragraph;
    subparagraph = parsedSuffix.subparagraph;
  }
  return {
    article,
    paragraph,
    subparagraph: subparagraph ? subparagraph.toUpperCase() : "",
    articleRangeEnd: ""
  };
}

function parseArticlePathInExplicitLawContext(value) {
  const parts = parseArticlePath(value);
  if (parts) return parts;
  const token = cleanArticleToken(value);
  const romanParagraphRange = token.match(/^(\d{1,4})\/[IVXLCDM]+-[IVXLCDM]+$/iu);
  if (romanParagraphRange) return parseArticlePath(romanParagraphRange[1]);
  const hyphenParagraph = token.match(/^(\d{1,4})-(\d{1,2}|[IVXLCDM]+|son)$/i);
  if (!hyphenParagraph) return null;
  return parseArticlePath(`${hyphenParagraph[1]}/${hyphenParagraph[2]}`);
}

function formatArticlePath(ref) {
  if (!ref?.article) return "";
  let out = String(ref.article);
  if (ref.paragraph) out += `/${ref.paragraph}`;
  if (ref.subparagraph) out += `${ref.paragraph ? "-" : "/"}${String(ref.subparagraph).toUpperCase()}`;
  return out;
}

function canonicalLegalRef(ref) {
  if (!ref?.law_no || !ref?.law_code || !ref?.article) return "";
  return [ref.law_no, ref.law_code, ref.article, ref.paragraph, ref.subparagraph]
    .map((item) => String(item || "").trim().toUpperCase())
    .filter(Boolean)
    .join(":");
}

function labelLegalRef(ref) {
  if (!ref?.law_code || !ref?.article) return "";
  const code = ref.law_code === "765TCK" ? "765 TCK" : ref.law_code;
  const pathValue = formatArticlePath(ref)
    .replace(/^GEÇİCİ-(\d+)/u, "Geçici $1")
    .replace(/^EK-(\d+)/u, "Ek $1");
  return `${code} ${pathValue}`.trim();
}

function normalizeLegalRef(ref) {
  if (!ref) return null;
  const law = lawByNo(ref.law_no) || lawByCode(ref.law_code) || null;
  const articleParts = parseArticlePath(formatArticlePath(ref) || ref.article);
  if (!law || !articleParts?.article) return null;
  return {
    law_no: law.law_no,
    law_code: law.law_code,
    law_name: law.name,
    article: articleParts.article,
    paragraph: articleParts.paragraph || String(ref.paragraph || ""),
    subparagraph: articleParts.subparagraph || String(ref.subparagraph || "").toUpperCase(),
    articleRangeEnd: articleParts.articleRangeEnd || String(ref.articleRangeEnd || ""),
    raw_reference: ref.raw_reference || ""
  };
}

function expandLegalRefRange(ref) {
  const normalized = normalizeLegalRef(ref);
  if (!normalized) return [];
  if (normalized.articleRangeEnd && !normalized.paragraph && !normalized.subparagraph) {
    const start = Number(normalized.article);
    const end = Number(normalized.articleRangeEnd);
    if (Number.isInteger(start) && Number.isInteger(end) && end > start && end - start <= 20) {
      return Array.from({ length: end - start + 1 }, (_, idx) => ({
        ...normalized,
        article: String(start + idx),
        articleRangeEnd: ""
      }));
    }
  }
  const raw = String(ref?.raw_reference || "").replace(/\s+/g, "");
  const looksLikeParagraphRange = normalized.paragraph
    && normalized.subparagraph
    && /^\d+$/.test(normalized.paragraph)
    && /^\d+$/.test(normalized.subparagraph)
    && raw.includes(`${normalized.article}/${normalized.paragraph}-${normalized.subparagraph}`);
  if (!looksLikeParagraphRange) return [normalized];
  const start = Number(normalized.paragraph);
  const end = Number(normalized.subparagraph);
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || end - start > 20) return [normalized];
  return Array.from({ length: end - start + 1 }, (_, idx) => ({
    ...normalized,
    paragraph: String(start + idx),
    subparagraph: ""
  }));
}

function legalRefFromBody(body = {}) {
  const lawNo = String(body.lawNo || body.law_no || "").trim();
  const lawCode = String(body.lawCode || body.law_code || "").trim();
  const article = String(body.article || "").trim();
  if (!article && !lawNo && !lawCode) return null;
  const law = lawByNo(lawNo) || lawByCode(lawCode) || lawByCode(lawCode, lawNo);
  const parts = parseArticlePath([
    article,
    body.paragraph || body.fikra ? body.paragraph || body.fikra : "",
    body.subparagraph || body.bent ? body.subparagraph || body.bent : ""
  ].filter(Boolean).join("/"));
  if (!law || !parts?.article) return null;
  return normalizeLegalRef({ ...law, ...parts });
}

function parseLegalReferenceInput(value, options = {}) {
  const input = String(value || "").trim();
  if (!input) return null;

  const canonical = input.match(/\b(\d{3,4}):([A-Za-z0-9ÇĞİÖŞÜçğıöşü]+):(\d{1,4}|(?:GEÇİCİ|GECICI|EK)-?\d{1,4})(?::([^:\s]+))?(?::([^:\s]+))?\b/iu);
  if (canonical) {
    const law = lawByNo(canonical[1]) || lawByCode(canonical[2], canonical[1]);
    return normalizeLegalRef({
      ...(law || {}),
      article: canonical[3],
      paragraph: canonical[4] || "",
      subparagraph: canonical[5] || "",
      raw_reference: canonical[0]
    });
  }

  const compactSpecialArticle = input.match(/\b(\d{3,4})\/((?:GEÇİCİ|GECICI|EK)[-\s]?(?:MADDE\s*)?\d{1,4}(?:\/[0-9A-Za-zÇĞİÖŞÜçğıöşü]+(?:[-/][0-9A-Za-zÇĞİÖŞÜçğıöşü]+)*)?)\b/iu);
  if (compactSpecialArticle) {
    const law = lawByNo(compactSpecialArticle[1]);
    const parts = parseArticlePath(compactSpecialArticle[2]);
    if (law && parts) return normalizeLegalRef({ ...law, ...parts, raw_reference: compactSpecialArticle[0] });
  }

  const compactLaw = input.match(/\b(\d{3,4})\/(\d{1,4}(?:(?:\/|-)[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?)\b/u);
  if (compactLaw) {
    const law = lawByNo(compactLaw[1]);
    const parts = parseArticlePath(compactLaw[2]);
    if (law && parts) return normalizeLegalRef({ ...law, ...parts, raw_reference: compactLaw[0] });
  }

  const numbered = input.match(/\b(\d{3,4})\s*sayılı[\s\S]{0,90}?(\d{1,4}(?:(?:\/|-)[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?)\s*(?:\.?\s*(?:madde|mad\.?|maddesi|maddesinin|fıkra|uyarınca|kapsamında)|\b)/iu);
  if (numbered) {
    const law = lawByNo(numbered[1]);
    const parts = parseArticlePath(numbered[2]);
    if (law && parts) return normalizeLegalRef({ ...law, ...parts, raw_reference: numbered[0] });
  }

  const code = input.match(/\b(TCK|TCY|CMK|CMUK|HUMK|HMK|İYUK|IYUK|TMK|VUK|INF|İnfaz|CGTİHK|CGTIHK)\b[\s'’`A-Za-zÇĞİÖŞÜçğıöşü.]{0,30}?(?:madde|mad\.?|md\.?|m\.?)?\s*(\d{1,4}(?:(?:\s*-\s*\d{1,4})|(?:\/|-)[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?)\b/u);
  if (code) {
    const law = lawByCode(code[1]);
    const parts = parseArticlePath(code[2]);
    if (law && parts) return normalizeLegalRef({ ...law, ...parts, raw_reference: code[0] });
  }

  if (options.defaultLawCode) {
    const partsOnly = input.match(/\b(\d{1,4}(?:\/[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?)\b/u);
    const law = lawByCode(options.defaultLawCode);
    const parts = partsOnly ? parseArticlePath(partsOnly[1]) : null;
    if (law && parts) return normalizeLegalRef({ ...law, ...parts, raw_reference: partsOnly[0] });
  }

  return null;
}

function contextSnippet(text, index, length = 280) {
  const source = String(text || "");
  const start = Math.max(0, index - Math.round(length / 3));
  return `${start > 0 ? "..." : ""}${source.slice(start, start + length).replace(/\s+/g, " ")}${start + length < source.length ? "..." : ""}`;
}

function isPlausibleArticleToken(token, lawNo) {
  const parts = parseArticlePath(token);
  if (!parts?.article) return false;
  if (/^(?:GEÇİCİ|EK)-\d{1,4}$/u.test(parts.article)) return true;
  const articleNumber = Number(parts.article);
  if (!Number.isFinite(articleNumber) || articleNumber <= 0 || articleNumber > 9999) return false;
  if (String(parts.article) === String(lawNo)) return false;
  if (articleNumber >= 1900 && articleNumber <= 2099) return false;
  return true;
}

function legalCitationWindow(windowText) {
  const compact = String(windowText || "");
  const barriers = [
    /(?<![\p{L}])(?:Türk\s+)?Ticaret\s+(?:Kanun|Yasa)/iu,
    new RegExp(`\\b(?:${LEGAL_CODE_PATTERN})\\b`, "iu"),
    /\b(?:Aynı|Ayni|Anılan|Anilan|Mezkur)\s+(?:Kanun|Yasa)/iu,
    /(?:Tüzüğ|Tüzük|Yönetmeli)[\p{L}]*/iu,
    /(?:(?<!Toplu\s)(?<!Toplu\s\.\.\.\s)(?<!Toplu\sİş\s)Sözleşme|Şartname|Protokol|Tarife|Genelge)[\p{L}]*/iu,
    /\b(?:TCK|TCY|CMK|CMUK|HUMK|HMK|İYUK|IYUK|TMK|VUK|BK|MK|INF|CGTİHK|CGTIHK)\b/iu,
    /\b(?:Türk\s+(?:Ceza|Medeni)|Ceza\s+Muhakeme|Hukuk\s+(?:Usul[üu]?(?:\s+Muhakemeler[ıi])?|Muhakemeler[ıi]|Muhakeme)|Borçlar|Terörle\s+Mücadele|İcra\s+(?:ve\s+)?İflas|İş|Tebligat|Harçlar|Avukatlık|İmar|Kadastro|Kat\s+Mülkiyeti|Karayolları\s+Trafik|Trafik|Mera|Noterlik|Tüketicinin\s+Korunması|Tüketici)\s+(?:Kanun|Yasa|Hakkında|Hakkındaki)/iu,
    /\n\s*\n/u,
    /\bAnayasa(?:'|’|nın|nin|nun|nün)?\b/iu,
    /\bİçtüzüğ[üu]\b/iu,
    /\bYürürlük\s+ve\s+Uygulama\s+Şekli\b/iu,
    /\bB\.\s*No\b/iu,
    /\bBaşvuru\s+Numarası\b/iu,
    new RegExp(`\\b\\d{3,4}\\s*${LAW_BOUNDARY_QUALIFIER_PATTERN}(?=\\s|$|[.,;:])`, "iu"),
    /§/u
  ];
  const barrierIndex = barriers
    .flatMap((pattern) => {
      const flags = Array.from(new Set(`${pattern.flags}g`.split(""))).join("");
      const regex = new RegExp(pattern.source, flags);
      const indexes = [];
      let match;
      while ((match = regex.exec(compact)) !== null) {
        indexes.push(match.index);
        if (regex.lastIndex === match.index) regex.lastIndex += 1;
      }
      return indexes;
    })
    .sort((a, b) => a - b)[0];
  return barrierIndex !== undefined ? compact.slice(0, barrierIndex) : compact;
}

function collectArticleTokens(sequence, baseIndex, lawNo, target, seen) {
  const tokenRegex = /\b((?:\d|l(?=\d)|(?<=\d)l){1,4}(?:(?:\s*-\s*(?:\d|l(?=\d)|(?<=\d)l){1,4})|(?:\/|-)[0-9A-Za-zÇĞİÖŞÜçğıöşü]+(?:[.\-/][0-9A-Za-zÇĞİÖŞÜçğıöşü]+)*)?)\b/giu;
  let tokenMatch;
  while ((tokenMatch = tokenRegex.exec(sequence)) !== null) {
    const raw = tokenMatch[1];
    const beforeToken = sequence.slice(Math.max(0, tokenMatch.index - 24), tokenMatch.index);
    if (/geçici\s+(?:madde\s+)?$/iu.test(beforeToken)) continue;
    const afterToken = sequence.slice(tokenRegex.lastIndex, tokenRegex.lastIndex + 20);
    if (/^\s*(?:S\.?|say[ıi]l[ıi])(?=\s|$|[.,;:])/iu.test(afterToken)) continue;
    const articleRange = raw.replace(/\s+/g, "").match(/^(\d{1,3})-(\d{1,3})$/);
    if (articleRange) {
      const start = Number(articleRange[1]);
      const end = Number(articleRange[2]);
      if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end - start <= 20) {
        for (let article = start; article <= end; article += 1) {
          const normalized = String(article);
          if (String(article) === String(lawNo) || seen.has(normalized)) continue;
          seen.add(normalized);
          target.push({ raw: normalized, index: baseIndex + tokenMatch.index });
        }
      }
      continue;
    }
    if (!isPlausibleArticleToken(raw, lawNo)) continue;
    const normalized = formatArticlePath(parseArticlePath(raw));
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    target.push({ raw, index: baseIndex + tokenMatch.index });
  }
}

function collectTrailingArticleTokensAfter(text, startIndex, lawNo) {
  const tail = legalCitationWindow(String(text || "").slice(startIndex, startIndex + 140));
  const sequenceMatch = tail.match(/^\s*(?:,|;|ve\b|ile\b)\s*(((?:\d|l(?=\d)|(?<=\d)l){1,3}(?:\/[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?\s*(?:,|;|\s+ve\s+|\s+ile\s+)?\s*){1,8})/iu);
  if (!sequenceMatch) return [];
  if (/^\s*(?:S\.?|say[ıi]l[ıi])(?=\s|$|[.,;:])/iu.test(tail.slice(sequenceMatch[0].length, sequenceMatch[0].length + 20))) return [];
  const tokens = [];
  collectArticleTokens(sequenceMatch[1], startIndex + sequenceMatch.index + sequenceMatch[0].indexOf(sequenceMatch[1]), lawNo, tokens, new Set());
  return tokens;
}

function collectTrailingTemporaryArticleTokensAfter(text, startIndex) {
  const tail = String(text || "").slice(startIndex, startIndex + 180);
  const match = tail.match(/^\s*\.?\s*(?:(?:,|;|ve|ile)\s+)?(?:eklenen\s+)?geçici\s+(?:madde\s+)?(\d{1,4})(?:\s*\/\s*([0-9A-Za-zÇĞİÖŞÜçğıöşü]+(?:\s*[-/]\s*[0-9A-Za-zÇĞİÖŞÜçğıöşü]+)*))?\s*\.?\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde)?/iu);
  if (!match) return [];
  const markerOffset = match[0].toLocaleLowerCase("tr-TR").indexOf("geçici");
  return [{ raw: `GEÇİCİ-${match[1]}${match[2] ? `/${match[2].replace(/\s+/g, "")}` : ""}`, index: startIndex + Math.max(markerOffset, 0) }];
}

function collectSharedTemporaryArticleTokenAfter(text, startIndex) {
  const tail = String(text || "").slice(startIndex, startIndex + 120);
  const match = tail.match(/^\s*(?:,|;|ve|ile)\s+(\d{1,4})(?:\s*['’]?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü))?\s*\.?\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde)\b/iu);
  if (!match) return null;
  return { raw: `GEÇİCİ-${match[1]}`, index: startIndex + match[0].indexOf(match[1]) };
}

function extractArticleTokensFromContext(windowText, lawNo) {
  const tokens = [];
  const seen = new Set();
  const rawWindow = String(windowText || "");
  const text = legalCitationWindow(rawWindow);

  const compactParagraphSubparagraphRegex = /\b(\d{1,4})\s*\/\s*(\d{1,2})\s*-\s*(\d{1,2})\s*-\s*([A-Za-zÇĞİÖŞÜçğıöşü](?:\s*-\s*[A-Za-zÇĞİÖŞÜçğıöşü])*)\b/giu;
  let compactMatch;
  while ((compactMatch = compactParagraphSubparagraphRegex.exec(text)) !== null) {
    const subparagraph = compactMatch[4].replace(/\s+/g, "").toLocaleUpperCase("tr-TR");
    const variants = [
      `${compactMatch[1]}/${compactMatch[2]}`,
      `${compactMatch[1]}/${compactMatch[3]}-${subparagraph}`
    ];
    for (const raw of variants) {
      const normalized = formatArticlePath(parseArticlePath(raw));
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      tokens.push({ raw, evidenceRaw: compactMatch[0], index: compactMatch.index });
    }
  }

  const beforeSecondaryRuleRegex = new RegExp(`\\b(${ARTICLE_PATH_PATTERN})\\s*\\.?(?:\\s|\\u00a0)*(?:['’]?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü)\\s*)?(?:,|;|ve|ile|\\()\\s*(?:[^.;\\n]{0,80}?\\b)?(?:Tüzüğ|Tüzük|Yönetmeli|Türk\\s+(?:Ceza|Medeni|Borçlar)|Ceza\\s+Muhakeme|Hukuk\\s+(?:Usul[üu]?(?:\\s+Muhakemeler[ıi])?|Muhakemeler[ıi]|Muhakeme)|Borçlar|Terörle\\s+Mücadele|İcra\\s+(?:ve\\s+)?İflas|İş|Tebligat|Harçlar|Avukatlık|İmar|Kadastro|Kat\\s+Mülkiyeti|Karayolları\\s+Trafik|Trafik|Mera|Noterlik|Tüketicinin\\s+Korunması|Tüketici)`, "giu");
  let boundaryMatch;
  while ((boundaryMatch = beforeSecondaryRuleRegex.exec(rawWindow)) !== null) {
    if (boundaryMatch.index > text.length + 1) continue;
    collectArticleTokens(boundaryMatch[1], boundaryMatch.index, lawNo, tokens, seen);
  }

  const textualArticleRangeRegex = new RegExp(`\\b(${ARTICLE_NUM_PATTERN})\\s+(?:ila|ile)\\s+(${ARTICLE_NUM_PATTERN})\\s*\\.?(?:\\s*['’]?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü))?\\s+(?:madde|maddesi|maddesinde|maddesinin|maddeleri)`, "giu");
  let match;
  while ((match = textualArticleRangeRegex.exec(text)) !== null) {
    const start = Number(cleanArticleToken(match[1]));
    const end = Number(cleanArticleToken(match[2]));
    if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) continue;
    if (end - start <= 20) collectArticleTokens(`${start}-${end}`, match.index, lawNo, tokens, seen);
    else {
      collectArticleTokens(String(start), match.index, lawNo, tokens, seen);
      collectArticleTokens(String(end), match.index + match[0].lastIndexOf(match[2]), lawNo, tokens, seen);
    }
    if (tokens.length >= 12) break;
  }

  const ordinalArticleParagraphRegex = new RegExp(`\\b(${ARTICLE_NUM_PATTERN})\\s*\\.?\\s*['’]?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü)\\s+madde(?:si|sinin|sinde|sine|den|nin)?\\s+(${ARTICLE_NUM_PATTERN})\\s*\\.?\\s*['’]?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü)\\s+fıkra(?:sı|sının|sında|sına|dan|nın)?`, "giu");
  while ((match = ordinalArticleParagraphRegex.exec(text)) !== null) {
    collectArticleTokens(`${match[1]}/${match[2]}`, match.index, lawNo, tokens, seen);
    if (tokens.length >= 12) break;
  }

  const maskedArticleRegex = new RegExp(`\\b(${ARTICLE_NUM_PATTERN})\\s*\\.{2,}\\s*(?:['’]?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü)\\s+)?(?:madde|maddesi|maddesinin|maddesinde|maddeleri)`, "giu");
  while ((match = maskedArticleRegex.exec(text)) !== null) {
    collectArticleTokens(match[1], match.index, lawNo, tokens, seen);
    if (tokens.length >= 12) break;
  }

  const afterMaddeRegex = /\b(?:Madde|mad\.?|md\.?|m\.)(?:\s*[:.]?\s*)+((?:(?:\d|l(?=\d)|(?<=\d)l){1,4}(?:(?:\s*-\s*(?:\d|l(?=\d)|(?<=\d)l){1,4})|(?:\/|-)[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?(?:\s*(?:,|;|\s+ve\s+|\s+ile\s+)\s*)?){1,12})/giu;
  while ((match = afterMaddeRegex.exec(text)) !== null) {
    collectArticleTokens(match[1], match.index + match[0].indexOf(match[1]), lawNo, tokens, seen);
    if (tokens.length >= 12) break;
  }

  const beforeMaddeRegex = /((?:\b(?:\d|l(?=\d)|(?<=\d)l){1,4}(?:(?:\s*-\s*(?:\d|l(?=\d)|(?<=\d)l){1,4})|(?:\/|-)[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?\s*(?:\.|,|;|\s+ve\s+|\s+ile\s+)?\s*){1,12})\s*\)?\s*(?:(?:['’])?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü)\s*)?(?:madde(?:si[a-zçğıöşü]*|yi|ye|de|den|nin|ler[a-zçğıöşü]*)?|mad\.?|md\.?|m\.)(?=\s|$|[).,;:])/giu;
  while ((match = beforeMaddeRegex.exec(text)) !== null) {
    const editorialContext = text.slice(Math.max(0, match.index - 50), beforeMaddeRegex.lastIndex + 2);
    if (/(?:Ek|Değişik)\s+(?:cümle|fıkra|madde)\s*:/iu.test(editorialContext)) continue;
    collectArticleTokens(match[1], match.index, lawNo, tokens, seen);
    if (tokens.length >= 10) break;
  }

  const spacedSlashArticleRegex = new RegExp(`\\b(${ARTICLE_NUM_PATTERN})\\s*\\.?\\s*\\/\\s*([0-9IVXLCDMl]+|son|SON|[A-Za-zÇĞİÖŞÜçğıöşü])\\s*\\)?\\s*(?:nci|ncı|ncu|ncü|inci|ıncı|uncu|üncü)?\\s*(?:madde|mad\\.?|maddesi|maddesinde|maddesinin|fıkra|fikra)`, "giu");
  while ((match = spacedSlashArticleRegex.exec(text)) !== null) {
    collectArticleTokens(`${match[1]}/${match[2]}`, match.index, lawNo, tokens, seen);
    if (tokens.length >= 12) break;
  }

  const articleDativeRegex = new RegExp(`\\b(${ARTICLE_PATH_PATTERN})\\s*['’]?(?:ye|ya|e|a)\\s+dayan(?:arak|ılarak|ilarak)?\\b`, "giu");
  while ((match = articleDativeRegex.exec(text)) !== null) {
    collectArticleTokens(match[1], match.index, lawNo, tokens, seen);
    if (tokens.length >= 12) break;
  }

  const articleNormativeReferenceRegex = new RegExp(`\\b(${ARTICLE_PATH_PATTERN})\\s*\\.?\\s*(?:hükmü|hükmünce|hükmüne|uyarınca|gereğince|kapsamında)(?=\\s|$|[.,;:)])`, "giu");
  while ((match = articleNormativeReferenceRegex.exec(text)) !== null) {
    const raw = match[1];
    if (!isPlausibleArticleToken(raw, lawNo)) continue;
    const normalized = formatArticlePath(parseArticlePath(raw));
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    tokens.push({ raw, index: match.index });
    if (tokens.length >= 12) break;
  }

  const articleParagraphRegex = new RegExp(`\\b(${ARTICLE_NUM_PATTERN})\\s*m\\s*\\/\\s*([0-9IVXLCDMl]+)\\s*\\.?\\s*fıkra[a-zçğıöşü]*\\b`, "giu");
  while ((match = articleParagraphRegex.exec(text)) !== null) {
    collectArticleTokens(`${match[1]}/${match[2]}`, match.index, lawNo, tokens, seen);
    if (tokens.length >= 12) break;
  }

  const continuationRegex = /\b((?:\d|l(?=\d)|(?<=\d)l){1,4}(?:\/[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?)\s*\.?\s*(?:ve\s+devam[ıi]|ve\s+izleyen|ve\s+takip\s+eden|vd\.?)\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde|mad\.)\b/giu;
  while ((match = continuationRegex.exec(text)) !== null) {
    collectArticleTokens(match[1], match.index, lawNo, tokens, seen);
    if (tokens.length >= 12) break;
  }

  const temporaryArticleRegex = /\bgeçici\s+(?:madde\s+)?(\d{1,4})(?:\s*\/\s*([0-9A-Za-zÇĞİÖŞÜçğıöşü]+(?:\s*[-/]\s*[0-9A-Za-zÇĞİÖŞÜçğıöşü]+)*))?\s*\.?(?:\s*(?:madde|maddesi|maddesinde|maddesinin|maddeleri))?/giu;
  while ((match = temporaryArticleRegex.exec(text)) !== null) {
    const normalized = `GEÇİCİ-${match[1]}${match[2] ? `/${match[2].replace(/\s+/g, "")}` : ""}`;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    tokens.push({ raw: normalized, index: match.index });
    if (tokens.length >= 12) break;
  }
  return tokens;
}

function addDetectedLegalRef(target, law, parts, rawReference, text, index) {
  const beforeReference = String(text || "").slice(Math.max(0, Number(index || 0) - 32), Number(index || 0));
  if (/^\d{1,4}$/u.test(String(parts?.article || "")) && /geçici\s+(?:madde\s+)?$/iu.test(beforeReference)) return;
  const refs = expandLegalRefRange({ ...law, ...parts, raw_reference: rawReference });
  refs.forEach((ref) => {
    const canonical = canonicalLegalRef(ref);
    if (!canonical) return;
    const position = Math.max(0, Number(index || 0));
    const evidence = { raw: rawReference, start: position, end: position + rawReference.length };
    const current = target.get(canonical);
    if (current) {
      if (!current.evidence.some(item => item.start === evidence.start && item.raw === evidence.raw)) current.evidence.push(evidence);
      return;
    }
    target.set(canonical, {
      ...ref,
      canonical,
      label: labelLegalRef(ref),
      position,
      evidence: [evidence],
      context: contextSnippet(text, index)
    });
  });
}

function shouldSkipAliasMatchForLaw(law, text, index, matchedAlias) {
  const sourceText = String(text || "");
  const alias = String(matchedAlias || "");
  const beforeAlias = sourceText
    .slice(Math.max(0, index - 16), index)
    .toLocaleUpperCase("tr-TR");
  const around = sourceText
    .slice(Math.max(0, index - 45), index + alias.length + 95)
    .toLocaleUpperCase("tr-TR");

  if (law.law_code === "TCK") {
    return /\b765\s*(?:S\.?|SAYILI)?\b/iu.test(around)
      || /\bM[ÜU]LGA\b/iu.test(around)
      || /\bESK[İI]\s+TCK\b/iu.test(around);
  }

  if (law.law_code === "765TCK" && /\b5237\s*(?:S\.?|SAYILI)\b/iu.test(around)) return true;

  if (law.law_code === "BK" && /T[ÜU]RK\s*$/u.test(beforeAlias)) return true;

  if (law.law_code === "CMK") {
    const afterAlias = sourceText
      .slice(index + alias.length, index + alias.length + 90)
      .toLocaleUpperCase("tr-TR");
    if (/^['’]?(?:NIN|NİN|IN|İN)?\s+Y[ÜU]R[ÜU]RL/u.test(afterAlias)) return true;
  }

  if (law.law_code === "HMK") {
    return /\b1086\s*(?:S\.?|SAYILI)?\b/iu.test(around)
      || /\bHUMK\b/iu.test(around)
      || /\bM[ÜU]LGA\b/iu.test(around);
  }

  if (law.law_code === "TMK" && /\b(?:3713|4721)\s*(?:S\.?|say[ıi]l[ıi])\b/iu.test(around)) {
    return true;
  }

  if (law.law_no === "4721") {
    const isCivilTransitionLawTitle = around.includes("YÜRÜRLÜĞÜ VE UYGULAMA ŞEKLİ")
      || around.includes("YURURLUGU VE UYGULAMA SEKLI");
    return /\b4722\s*(?:S\.?|SAYILI)\b/iu.test(around)
      && isCivilTransitionLawTitle;
  }

  if (law?.law_no === "4857") {
    const afterAlias = sourceText.slice(index + alias.length, index + alias.length + 90);
    if (/\(\s*1475\s*\)/u.test(afterAlias)) return true;
  }

  if (law.law_code === "AY") {
    const afterAlias = sourceText.slice(index + alias.length, index + alias.length + 24);
    return /^\s+Mahkemesi\b/iu.test(afterAlias);
  }

  return false;
}

function isAmendingLawModifier(text, index, matchedText) {
  let tail = String(text || "")
    .slice(Math.max(0, index) + String(matchedText || "").length, Math.max(0, index) + String(matchedText || "").length + 80)
    .toLocaleUpperCase("tr-TR");
  tail = tail.replace(/\s+(?:YAPILAN|YAPILMIŞ)\s+(?=DEĞİŞ)/u, " ");
  return /^['’]?(?:NIN|NİN|NUN|NÜN|IN|İN|UN|ÜN)?\s*(?:İLE|ILE|LA|LE|YLA|YLE)\s+DEĞİŞ(?:İK|TİRİLEN|TIRILEN)/u.test(tail);
}

function hasInterveningLawMarker(text) {
  const source = String(text || "");
  if (/(?<![\p{L}])(?:Türk\s+)?Ticaret\s+(?:Kanun|Yasa)/iu.test(source)) return true;
  const markerPattern = new RegExp(`\\b(?:${LEGAL_CODE_PATTERN})\\b|\\b(?:(?:Türk\\s+(?:Ceza|Medeni)|Ceza\\s+Muhakeme|Hukuk\\s+(?:Usul[üu]?(?:\\s+Muhakemeler[ıi])?|Muhakemeler[ıi]|Muhakeme)|Borçlar|Terörle\\s+Mücadele|İcra\\s+(?:ve\\s+)?İflas|İş|Tebligat|Harçlar|Avukatlık|İmar|Kadastro|Kat\\s+Mülkiyeti|Karayolları\\s+Trafik|Trafik|Mera|Noterlik|Tüketicinin\\s+Korunması|Tüketici)\\s+(?:Kanun|Yasa|Hakkında|Hakkındaki))`, "iu");
  return markerPattern.test(source);
}

function previousNumberedLawBefore(text, index) {
  const sourceText = String(text || "");
  const start = Math.max(0, Number(index || 0) - 700);
  const segment = sourceText.slice(start, Number(index || 0));
  const markerRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*${LAW_NUMBER_QUALIFIER_PATTERN}\\s+${LAW_TITLE_PATTERN}`, "giu");
  let marker;
  let last = null;
  while ((marker = markerRegex.exec(segment)) !== null) {
    if (isAmendingLawModifier(segment, marker.index, marker[0])) continue;
    const law = lawByTextMarker(marker[0], marker[1]) || lawByNo(marker[1]);
    const afterMarker = segment.slice(marker.index + marker[0].length);
    if (law && !hasInterveningLawMarker(afterMarker)) last = { law, index: start + marker.index, raw: marker[0] };
  }
  return last;
}

function previousDetectedLawBefore(refs, text, index) {
  const sourceText = String(text || "");
  let best = null;
  for (const ref of refs.values()) {
    const evidence = Array.isArray(ref.evidence) && ref.evidence.length ? ref.evidence : [{ start: ref.position || 0, end: Number(ref.position || 0) + String(ref.raw_reference || "").length }];
    for (const item of evidence) {
      const end = Number(item.end || item.start || 0);
      if (!Number.isFinite(end) || end >= index) continue;
      if (best && end <= best.end) continue;
      const between = sourceText.slice(end, index);
      if (hasInterveningLawMarker(between)) continue;
      best = { law: lawByNo(ref.law_no) || ref, end };
    }
  }
  return best;
}

function insertionTargetLawBefore(text, index) {
  const sourceText = String(text || "");
  const start = Math.max(0, Number(index || 0) - 320);
  const segment = sourceText.slice(start, Number(index || 0));
  const numberedTargetRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*${LAW_NUMBER_QUALIFIER_PATTERN}\\s+(?:KHK|KANUN\\s+HÜKMÜNDE\\s+KARARNAME(?:Sİ)?|KANUN|YASA)(?:['’]?(?:na|ne|ya|ye|a|e))?(?:\\s*\\([^)]{0,80}\\))?\\s+eklenen\\s*$`, "iu");
  const numberedTarget = segment.match(numberedTargetRegex);
  if (numberedTarget) return { law: lawByNo(numberedTarget[1]), index: start + numberedTarget.index };
  const targetSuffixRegex = new RegExp(`^(?:\\.|['’])?(?:na|ne|ya|ye|a|e)\\s+(?:(?:${LAW_NO_PATTERN}\\s*${LAW_NUMBER_QUALIFIER_PATTERN})[\\s\\S]{0,190}?)?eklenen\\s*$`, "iu");
  let best = null;
  for (const law of Object.values(LAW_REGISTRY)) {
    for (const alias of law.aliases.filter((value) => !/^\d+$/u.test(value))) {
      const regex = new RegExp(escapeRegExp(alias), "giu");
      let match;
      while ((match = regex.exec(segment)) !== null) {
        const before = segment[match.index - 1] || "";
        const after = segment[match.index + match[0].length] || "";
        if (/[\p{L}]/u.test(before) || (/[\p{L}]/u.test(after) && !/[aneyi]/iu.test(after))) continue;
        const suffix = segment.slice(match.index + match[0].length);
        if (!targetSuffixRegex.test(suffix)) continue;
        if (!best || match.index > best.index) best = { law, index: start + match.index };
      }
    }
  }
  return best;
}

function extractLegalReferences(text) {
  const sourceText = String(text || "");
  const refs = new Map();
  if (!sourceText) return [];

  const quotedLongTitleArticleRegex = new RegExp(
    `\\b(${LAW_NO_PATTERN})\\s*${LAW_NUMBER_QUALIFIER_PATTERN}\\s+[“\"]([^”\"\\n]{1,420})[”\"]\\s*(?:KANUN|YASA)(?:['’]?(?:nın|nin|nun|nün|ın|in|un|ün))?\\s+(?:(geçici)\\s+)?(?:madde\\s+)?(${ARTICLE_NUM_PATTERN})(?:\\s*\\/\\s*([0-9IVXLCDM]+))?\\s*\\.?\\s*(?:['’]?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü)\\s*)?(?:maddesinin|maddesinde|maddesi|madde)`,
    "giu"
  );
  let match;
  while ((match = quotedLongTitleArticleRegex.exec(sourceText)) !== null) {
    const law = lawByNo(match[1]);
    const rawPath = `${match[3] ? "GEÇİCİ-" : ""}${match[4]}${match[5] ? `/${match[5]}` : ""}`;
    const parts = parseArticlePath(rawPath);
    if (law && parts) addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
  }

  const numberedAppendixArticleRegex = new RegExp(
    `\\b(${LAW_NO_PATTERN})\\s*${LAW_NUMBER_QUALIFIER_PATTERN}\\s+(?:KANUN|YASA)(?:['’]?(?:nın|nin|nun|nün|ın|in|un|ün))?\\s+(?:(?:${LAW_NO_PATTERN})\\s*${LAW_NUMBER_QUALIFIER_PATTERN}\\s+(?:KANUN|YASA)${LAW_AMENDMENT_JOIN_PATTERN}\\s+değiş(?:ik|tirilen|tırılan)\\s+)?EK\\s*\\.?\\s*(?:MADDE\\s*)?(${ARTICLE_NUM_PATTERN})(?:\\s*['’]?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü))?\\s*\\.?\\s*(?:maddesinin|maddesinde|maddesi|madde)(?:\\s+([0-9IVXLCDM]+)\\s*\\.?\\s*bend(?:i|idir|inde|inin)?)?`,
    "giu"
  );
  while ((match = numberedAppendixArticleRegex.exec(sourceText)) !== null) {
    const law = lawByNo(match[1]);
    const parts = parseArticlePath(`EK-${match[2]}${match[3] ? `/${match[3]}` : ""}`);
    if (law && parts) addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
  }

  const codeFirstAmendedLawRegex = new RegExp(`(?<![\\p{L}])(${LEGAL_CODE_PATTERN}|İnfaz)(?![\\p{L}])\\.?\\s*['’\x60]?(?:nın|nin|nun|nün|ın|in|un|ün)?\\s*${LAW_NO_PATTERN}\\s*(?:S\\.?|say[ıi]l[ıi])\\s+(?:KANUN|YASA)${LAW_AMENDMENT_JOIN_PATTERN}\\s+değiş(?:ik|tirilen|tırılan)\\s+(${ARTICLE_PATH_PATTERN})\\s*\\.?\\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde|mad\\.|fıkra|hükmü)?`, "giu");
  while ((match = codeFirstAmendedLawRegex.exec(sourceText)) !== null) {
    let law = lawByCode(match[1]);
    const parts = parseArticlePath(match[2]);
    if (law && parts) {
      law = resolveDetectedLaw(law, match[0], parts, sourceText, match.index);
      addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
      const trailingTokens = collectTrailingArticleTokensAfter(sourceText, match.index + match[0].length, law.law_no);
      trailingTokens.forEach((token) => {
        const trailingParts = parseArticlePath(token.raw);
        if (trailingParts) addDetectedLegalRef(refs, law, trailingParts, token.raw, sourceText, token.index);
      });
    }
  }

  const directCodeRegex = new RegExp(`(?<![\\p{L}])(?:(\\d{3,4})\\s*sayılı\\s+)?(${LEGAL_CODE_PATTERN}|İnfaz)(?![\\p{L}])\\.?\\s*['’\x60]?(?:nın|nin|nun|nün|na|ne|da|de)?\\s*(?:da|de)?\\s*(?:m\\.?|md\\.?|madde)?\\s*(${ARTICLE_PATH_PATTERN})(?![\\p{L}0-9])`, "giu");
  while ((match = directCodeRegex.exec(sourceText)) !== null) {
    const afterMatch = sourceText.slice(match.index + match[0].length, match.index + match[0].length + 24);
    if (/^\s*(?:S\.?|say[ıi]l[ıi])(?=\s|$|[.,;:])/iu.test(afterMatch)) continue;
    let law = lawByCode(match[2], match[1]);
    const parts = parseArticlePathInExplicitLawContext(match[3]);
    if (law && parts) {
      law = resolveDetectedLaw(law, match[0], parts, sourceText, match.index);
      addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
      const trailingTokens = collectTrailingArticleTokensAfter(sourceText, match.index + match[0].length, law.law_no);
      trailingTokens.forEach((token) => {
        const trailingParts = parseArticlePath(token.raw);
        const trailingLaw = resolveDetectedLaw(law, token.raw, trailingParts, sourceText, token.index);
        if (trailingParts) addDetectedLegalRef(refs, trailingLaw, trailingParts, token.raw, sourceText, token.index);
      });
    }
  }

  const compactCodeArticleRegex = new RegExp(`(?<![\\p{L}])(${LEGAL_CODE_PATTERN}|İnfaz)\\.?\\s*['’\x60]?(?:nın|nin|nun|nün|na|ne|da|de)?\\s*(?:madde|mad\\.?|md\\.?|m\\.?)\\s*\\.?\\s*(${ARTICLE_PATH_PATTERN})(?![\\p{L}0-9])`, "giu");
  while ((match = compactCodeArticleRegex.exec(sourceText)) !== null) {
    let law = lawByCode(match[1]);
    const parts = parseArticlePathInExplicitLawContext(match[2]);
    if (law && parts) {
      law = resolveDetectedLaw(law, match[0], parts, sourceText, match.index);
      addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
      const trailingTokens = collectTrailingArticleTokensAfter(sourceText, match.index + match[0].length, law.law_no);
      trailingTokens.forEach((token) => {
        const trailingParts = parseArticlePath(token.raw);
        const trailingLaw = resolveDetectedLaw(law, token.raw, trailingParts, sourceText, token.index);
        if (trailingParts) addDetectedLegalRef(refs, trailingLaw, trailingParts, token.raw, sourceText, token.index);
      });
    }
  }

  const longEndpointRangeRegex = new RegExp(`(?<![\\p{L}])(?:(\\d{3,4})\\s*sayılı\\s+)?(${LEGAL_CODE_PATTERN}|İnfaz)(?![\\p{L}])\\.?\\s*['’\x60]?(?:nın|nin|nun|nün|na|ne|da|de)?\\s*(?:m\\.?|md\\.?|madde)?\\s*(\\d{1,4})\\s*-\\s*(\\d{1,4})(?![\\p{L}0-9])`, "giu");
  while ((match = longEndpointRangeRegex.exec(sourceText)) !== null) {
    let law = lawByCode(match[2], match[1]);
    const start = Number(match[3]);
    const end = Number(match[4]);
    if (!law || !Number.isInteger(start) || !Number.isInteger(end) || end <= start || end - start <= 20 || end - start > 100) continue;
    law = resolveDetectedLaw(law, match[0], { article: match[3] }, sourceText, match.index);
    addDetectedLegalRef(refs, law, { article: match[3], paragraph: "", subparagraph: "", articleRangeEnd: "" }, match[0], sourceText, match.index);
    addDetectedLegalRef(refs, law, { article: match[4], paragraph: "", subparagraph: "", articleRangeEnd: "" }, match[0], sourceText, match.index);
  }

  const enforcementShortAmendedRegex = new RegExp(`(?<![\\p{L}])(?:İK|IK|İİY|IIY)(?![\\p{L}])\\.?\\s*['’\x60]?(?:nın|nin|nun|nün|ın|in|un|ün)?\\s*${LAW_NO_PATTERN}\\s*(?:S\\.?|say[ıi]l[ıi])\\s+(?:KANUN|YASA)${LAW_AMENDMENT_JOIN_PATTERN}\\s+değiş(?:ik|tirilen|tırılan)\\s+(${ARTICLE_PATH_PATTERN})\\s*\\.?\\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde|mad\\.|fıkra|hükmü)?`, "giu");
  while ((match = enforcementShortAmendedRegex.exec(sourceText)) !== null) {
    const parts = parseArticlePath(match[1]);
    if (parts) addDetectedLegalRef(refs, LAW_REGISTRY.IIK, parts, match[0], sourceText, match.index);
  }

  const enforcementShortDirectRegex = new RegExp(`(?<![\\p{L}])(?:İK|IK|İİY|IIY)(?![\\p{L}])\\.?\\s*['’\x60]?(?:nın|nin|nun|nün|na|ne|da|de)?\\s*(?:da|de)?\\s*(?:m\\.?|md\\.?|madde)?\\s*(${ARTICLE_PATH_PATTERN})(?![\\p{L}0-9])`, "giu");
  while ((match = enforcementShortDirectRegex.exec(sourceText)) !== null) {
    const afterMatch = sourceText.slice(match.index + match[0].length, match.index + match[0].length + 24);
    if (/^\s*(?:S\.?|say[ıi]l[ıi])(?=\s|$|[.,;:])/iu.test(afterMatch)) continue;
    const parts = parseArticlePath(match[1]);
    if (parts) addDetectedLegalRef(refs, LAW_REGISTRY.IIK, parts, match[0], sourceText, match.index);
  }

  const decreeLawRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*(?:S\\.?|say[ıi]l[ıi])\\s+KHK\\s*['’\x60]?\\s*(?:nın|nin|nun|nün|na|ne)?\\s+(${ARTICLE_PATH_PATTERN})(?![\\p{L}0-9])`, "giu");
  while ((match = decreeLawRegex.exec(sourceText)) !== null) {
    const law = lawByNo(match[1]);
    const parts = parseArticlePath(match[2]);
    if (law && parts) addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
  }

  const principalDecreeLawAmendedArticleRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*(?:S\\.?|say[ıi]l[ıi])\\s+KHK\\.?\\s*['’\x60]?\\s*(?:nın|nin|nun|nün|ın|in|un|ün)?\\s*,?\\s*(?:(?:\\d{1,2}[./]\\d{1,2}[./]\\d{4}\\s+tarih\\s+ve\\s+)?${LAW_NO_PATTERN}\\s*(?:S\\.?|say[ıi]l[ıi])\\s+(?:KANUN|YASA)${LAW_AMENDMENT_JOIN_PATTERN}\\s+değiş(?:ik|tirilen|tırılan)\\s+)?(${ARTICLE_PATH_PATTERN})\\s*\\.?\\s*(?:maddesi[a-zçğıöşü]*|madde|mad\\.|hükmü)`, "giu");
  while ((match = principalDecreeLawAmendedArticleRegex.exec(sourceText)) !== null) {
    const law = lawByNo(match[1]);
    const parts = parseArticlePath(match[2]);
    if (law && parts) addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
  }

  const civilProcedureUsulAmendedRegex = /\busul[üu]n\s+(?:(?:\d{3,4})\s*(?:S\.?|say[ıi]l[ıi])\s+(?:Kanun|Yasa)(?:la|le|yla|yle|\s+ile)\s+değiş(?:ik|tirilen|tırılan)\s+)?(427|432|438|440|442)\s*\.?\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde|mad\.)\b/giu;
  while ((match = civilProcedureUsulAmendedRegex.exec(sourceText)) !== null) {
    const parts = parseArticlePath(match[1]);
    if (parts) addDetectedLegalRef(refs, LAW_REGISTRY.HUMK, parts, match[0], sourceText, match.index);
  }

  const civilProcedureShortRegex = /\busul[üu]n\s+(440|442)\s*\.?\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde|mad\.)\b/giu;
  while ((match = civilProcedureShortRegex.exec(sourceText)) !== null) {
    const around = sourceText
      .slice(Math.max(0, match.index - 180), match.index + match[0].length + 180)
      .toLocaleUpperCase("tr-TR");
    if (!around.includes("KARAR DÜZELTME")) continue;
    const parts = parseArticlePath(match[1]);
    if (parts) addDetectedLegalRef(refs, LAW_REGISTRY.HUMK, parts, match[0], sourceText, match.index);
  }

  const civilProcedureDecisionCorrectionPenaltyRegex = /\bkarar\s+düzeltme[\s\S]{0,220}?\b(?:Aynı|Ayni)\s+kanunun\s+(442)\s*\.?\s*(?:maddesi[a-zçğıöşü]*|madde|mad\.)\s+hükmünce/giu;
  while ((match = civilProcedureDecisionCorrectionPenaltyRegex.exec(sourceText)) !== null) {
    const parts = parseArticlePath(match[1]);
    if (parts) addDetectedLegalRef(refs, LAW_REGISTRY.HUMK, parts, match[0], sourceText, match.index);
  }

  const orphanOrmanAmendmentRegex = /\b(?:1744|2896|3302)\s*(?:S\.?|say[ıi]l[ıi])\s+(?:Kanun|Yasa)(?:la|le|yla|yle|\s+ile)\s+değişik\s+(2(?:\s*\/\s*[A-Za-zÇĞİÖŞÜçğıöşü]+)?)\s*\.?\s*(?:maddesi[a-zçğıöşü]*|madde|mad\.)\b/giu;
  while ((match = orphanOrmanAmendmentRegex.exec(sourceText)) !== null) {
    const around = sourceText
      .slice(Math.max(0, match.index - 240), match.index + match[0].length + 240)
      .toLocaleUpperCase("tr-TR");
    if (!around.includes("ORMAN")) continue;
    const parts = parseArticlePath(match[1]);
    if (parts) addDetectedLegalRef(refs, LAW_REGISTRY.ORMAN, parts, match[0], sourceText, match.index);
  }

  const consumerLawAnaphoraRegex = new RegExp(`\\bTüketicinin\\s+Korunması\\s+Hakkındak[ıi]\\s+Kanun[\\s\\S]{0,260}?\\bYasanın\\s+(${ARTICLE_PATH_PATTERN})\\s*\\.?\\s*(?:madde|mad\\.?|maddesi|maddesinde|maddesinin)`, "giu");
  while ((match = consumerLawAnaphoraRegex.exec(sourceText)) !== null) {
    const parts = parseArticlePath(match[1]);
    if (parts) addDetectedLegalRef(refs, LAW_REGISTRY.TUKETICI, parts, match[0], sourceText, match.index);
  }

  const principalFirstAmendedLawRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*(?:S\\.?|say[ıi]l[ıi])\\s+${LAW_TITLE_PATTERN}(?:['’]?(?:nın|nin|nun|nün|ın|in|un|ün))?\\s+(${LAW_NO_PATTERN})\\s*(?:S\\.?|say[ıi]l[ıi])\\s+(?:KANUN|YASA)${LAW_AMENDMENT_JOIN_PATTERN}\\s+değişik\\s+(${ARTICLE_PATH_PATTERN})\\s*\\.?\\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde|mad\\.|fıkra|uyarınca)?`, "giu");
  while ((match = principalFirstAmendedLawRegex.exec(sourceText)) !== null) {
    const law = lawByNo(match[1]);
    const parts = parseArticlePath(match[3]);
    if (law && parts) {
      addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
      for (const token of collectTrailingArticleTokensAfter(sourceText, match.index + match[0].trimEnd().length, law.law_no)) {
        const trailing = parseArticlePath(token.raw);
        if (trailing) addDetectedLegalRef(refs, law, trailing, token.raw, sourceText, token.index);
      }
      for (const token of collectTrailingTemporaryArticleTokensAfter(sourceText, match.index + match[0].trimEnd().length)) {
        const trailing = parseArticlePath(token.raw);
        if (trailing) addDetectedLegalRef(refs, law, trailing, token.raw, sourceText, token.index);
      }
    }
  }

  const principalFirstAmendedLawWithInterveningTextRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*(?:S\\.?|say[ıi]l[ıi])\\s+${LAW_TITLE_PATTERN}(?:['’]?(?:nın|nin|nun|nün|ın|in|un|ün))?[\\s\\S]{0,160}?\\b${LAW_NO_PATTERN}\\s*(?:S\\.?|say[ıi]l[ıi])\\s+(?:KANUN|YASA)${LAW_AMENDMENT_JOIN_PATTERN}\\s+değiş(?:ik|tirilen|tırılan)\\s+(${ARTICLE_PATH_PATTERN})\\s*\\.?\\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde|mad\\.|fıkra|hükmü)?`, "giu");
  while ((match = principalFirstAmendedLawWithInterveningTextRegex.exec(sourceText)) !== null) {
    const numberedLawMarkers = match[0].match(new RegExp(`\\b${LAW_NO_PATTERN}\\s*(?:S\\.?|say[ıi]l[ıi])`, "giu")) || [];
    if (numberedLawMarkers.length > 2) continue;
    const law = lawByNo(match[1]);
    const parts = parseArticlePath(match[2]);
    if (law && parts) {
      addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
      for (const token of collectTrailingTemporaryArticleTokensAfter(sourceText, match.index + match[0].trimEnd().length)) {
        const trailing = parseArticlePath(token.raw);
        if (trailing) addDetectedLegalRef(refs, law, trailing, token.raw, sourceText, token.index);
      }
    }
  }

  const priorLawArticleBeforeAmendmentRegex = new RegExp(`\\b${LAW_NO_PATTERN}\\s*${LAW_NUMBER_QUALIFIER_PATTERN}\\s+(?:KANUN|YASA)${LAW_AMENDMENT_JOIN_PATTERN}\\s+(?:yapılan\\s+)?değişiklikten\\s+önceki\\s+(${ARTICLE_NUM_PATTERN})(?:\\s+(?:ila|ile)\\s+(${ARTICLE_NUM_PATTERN}))?\\s*\\.?\\s*(?:['’]?(?:inci|ıncı|uncu|üncü|nci|ncı|ncu|ncü)\\s*)?(?:madde|maddesi|maddesinde|maddesinin|maddeleri)`, "giu");
  while ((match = priorLawArticleBeforeAmendmentRegex.exec(sourceText)) !== null) {
    const principal = previousNumberedLawBefore(sourceText, match.index);
    const start = Number(cleanArticleToken(match[1]));
    const end = match[2] ? Number(cleanArticleToken(match[2])) : start;
    if (!principal?.law || !Number.isInteger(start) || !Number.isInteger(end) || end < start) continue;
    const articles = end > start && end - start <= 20
      ? Array.from({ length: end - start + 1 }, (_, offset) => start + offset)
      : [...new Set([start, end])];
    for (const article of articles) {
      const parts = parseArticlePath(String(article));
      if (parts) addDetectedLegalRef(refs, principal.law, parts, match[0], sourceText, match.index);
    }
  }

  const knownCompactLawRegex = new RegExp(`\\b(${KNOWN_LAW_NOS.map(escapeRegExp).join("|")})\\/(${ARTICLE_PATH_PATTERN})\\b`, "giu");
  while ((match = knownCompactLawRegex.exec(sourceText)) !== null) {
    const prefix = sourceText.slice(Math.max(0, match.index - 18), match.index);
    if (/(?:\bE|\bK|ESAS|KARAR|DOSYA|SIRA|NO)\s*[:.]?\s*$/iu.test(prefix)) continue;
    const law = lawByNo(match[1]);
    const parts = parseArticlePath(match[2]);
    if (law && parts) {
      addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
    }
  }

  const numberedShortLawCodeRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*S\\.?\\s*[KY]\\.?\\s*['’\x60]?(?:nın|nin|nun|nün|na|ne|da|de)?\\s*(?:m\\.?|md\\.?|madde)\\s*\\.?\\s*(${ARTICLE_PATH_PATTERN})(?![\\p{L}0-9])`, "giu");
  while ((match = numberedShortLawCodeRegex.exec(sourceText)) !== null) {
    const law = lawByNo(match[1]);
    const parts = parseArticlePathInExplicitLawContext(match[2]);
    if (law && parts) addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
  }

  const bracketLawRegex = new RegExp(`\\b(?:(${LAW_NO_PATTERN})\\s*S\\.?\\s*)?(${LAW_TITLE_PATTERN}|TCK|CMK|CMUK|HUMK|HMK|İYUK|IYUK|TMK|VUK)(?:\\s*\\((${LAW_NO_PATTERN}|MÜLGA|MULGA)\\))?\\s*\\[\\s*(?:Ek\\s+)?Madde\\s+(${ARTICLE_PATH_PATTERN})\\s*\\]`, "giu");
  while ((match = bracketLawRegex.exec(sourceText)) !== null) {
    let law = lawByTextMarker(match[2], match[3] || match[1]);
    const parts = parseArticlePath(match[4]);
    if (law && parts) {
      law = resolveDetectedLaw(law, match[0], parts, sourceText, match.index);
      addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
    }
  }

  const genericBracketByNumberRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*S\\.?\\s*[^\\[\\n]{0,220}\\[\\s*(?:Ek\\s+)?Madde\\s+(${ARTICLE_PATH_PATTERN})\\s*\\]`, "giu");
  while ((match = genericBracketByNumberRegex.exec(sourceText)) !== null) {
    let law = lawByTextMarker(match[0], match[1]) || lawByNo(match[1]);
    const parts = parseArticlePath(match[2]);
    if (law && parts) {
      law = resolveDetectedLaw(law, match[0], parts, sourceText, match.index);
      addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
    }
  }

  const parenthesizedHeading = new RegExp(`^[^\\n]{0,180}?(?:KANUN[^\\n]{0,70}|YASA[^\\n]{0,70})\\(\\s*(${LAW_NO_PATTERN})\\s*\\)\\s*(?:\\[\\s*)?Madde\\s+(${ARTICLE_PATH_PATTERN})`, "gimu");
  while ((match = parenthesizedHeading.exec(sourceText)) !== null) {
    const law = lawByNo(match[1]);
    const parts = parseArticlePath(match[2]);
    if (law && parts) addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
  }

  const genericNumberedBareLawRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*${LAW_NUMBER_QUALIFIER_PATTERN}\\s+(?:KANUN(?:UN|A|DA)?|YAS[AIİıi](?:N[IIİıi]N|YA|DA)?)`, "giu");
  while ((match = genericNumberedBareLawRegex.exec(sourceText)) !== null) {
    if (isAmendingLawModifier(sourceText, match.index, match[0])) continue;
    const law = lawByNo(match[1]);
    if (!law) continue;
    const articleStart = match.index + match[0].length;
    const windowText = sourceText.slice(articleStart, articleStart + 500);
    const articleTokens = extractArticleTokensFromContext(windowText, law.law_no);
    const leadingBeforeBoundary = legalCitationWindow(windowText).match(new RegExp(`^\\s*(${ARTICLE_PATH_PATTERN})\\s*(?:,|;|ve|ile)\\s*$`, "iu"));
    if (leadingBeforeBoundary) {
      const parts = parseArticlePath(leadingBeforeBoundary[1]);
      if (parts) addDetectedLegalRef(refs, law, parts, leadingBeforeBoundary[1], sourceText, articleStart + leadingBeforeBoundary.index + leadingBeforeBoundary[0].indexOf(leadingBeforeBoundary[1]));
    }
    articleTokens.forEach((token) => {
      const parts = parseArticlePath(token.raw);
      if (parts) addDetectedLegalRef(refs, law, parts, token.evidenceRaw || token.raw, sourceText, articleStart + token.index);
    });
  }

  const genericNumberedLawRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*${LAW_NUMBER_QUALIFIER_PATTERN}\\s+${LAW_TITLE_PATTERN}`, "giu");
  while ((match = genericNumberedLawRegex.exec(sourceText)) !== null) {
    if (isAmendingLawModifier(sourceText, match.index, match[0])) continue;
    let law = lawByTextMarker(match[0], match[1]) || lawByNo(match[1]);
    if (!law) continue;
    const articleStart = match.index + match[0].length;
    const tail = sourceText.slice(articleStart, articleStart + 800);
    const suffix = tail.match(/^['’]?(?:sının|sinin|sunun|sünün|nın|nin|nun|nün|ının|inin|unun|ünün|ın|in|un|ün|na|ne|da|de|n)?\s*/iu)?.[0] || "";
    const afterSuffix = tail.slice(suffix.length);
    const modifier = afterSuffix.match(/^\s*değiş(?:ik|tirilen|tırılan)\s+/iu)?.[0] || "";
    const windowText = afterSuffix.slice(modifier.length);
    const articleTokens = extractArticleTokensFromContext(windowText, law.law_no);
    articleTokens.forEach((token) => {
      const parts = parseArticlePath(token.raw);
      const detectedLaw = resolveDetectedLaw(law, match[0], parts, sourceText, articleStart + suffix.length + modifier.length + token.index);
      if (parts) addDetectedLegalRef(refs, detectedLaw, parts, token.evidenceRaw || token.raw, sourceText, articleStart + suffix.length + modifier.length + token.index);
    });
  }

  const numberedShortTitleLawAbbrevRegex = new RegExp(`\\b(${LAW_NO_PATTERN})\\s*S\\.?\\s*[^.\\n]{0,90}?\\bK\\.?\\s*(?:madde|mad\\.?|md\\.?|m\\.?)\\s*(${ARTICLE_PATH_PATTERN})(?![\\p{L}0-9])`, "giu");
  while ((match = numberedShortTitleLawAbbrevRegex.exec(sourceText)) !== null) {
    const law = lawByNo(match[1]);
    const parts = parseArticlePathInExplicitLawContext(match[2]);
    if (law && parts) addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
  }

  for (const law of Object.values(LAW_REGISTRY)) {
    const aliasPatterns = [
      ...law.aliases.filter((alias) => !/^\d+$/.test(alias)).map(escapeRegExp)
    ];

    for (const pattern of aliasPatterns) {
      const aliasRegex = new RegExp(pattern, "giu");
      let aliasMatch;
      while ((aliasMatch = aliasRegex.exec(sourceText)) !== null) {
        const before = sourceText[aliasMatch.index - 1] || "";
        const after = sourceText[aliasMatch.index + aliasMatch[0].length] || "";
        const following = sourceText.slice(aliasMatch.index + aliasMatch[0].length, aliasMatch.index + aliasMatch[0].length + 16);
        const hasInflectionSuffix = /^['’]?(?:nın|nin|nun|nün|ndan|nden|dan|den|ın|in|un|ün|na|ne|da|de|n)(?=\s|[.,;:'’]|$)/iu.test(following);
        if (/[\p{L}]/u.test(before) || (/[\p{L}]/u.test(after) && !hasInflectionSuffix)) continue;
        const beforeSpan = sourceText.slice(Math.max(0, aliasMatch.index - 8), aliasMatch.index).toLocaleUpperCase("tr-TR");
        if (law.law_code === "MK" && /(?:H\.?\s*U\.?|T\.?)$/u.test(beforeSpan)) continue;
        if (shouldSkipAliasMatchForLaw(law, sourceText, aliasMatch.index, aliasMatch[0])) continue;
        const articleStart = aliasMatch.index + aliasMatch[0].length;
        const tail = sourceText.slice(articleStart, articleStart + 260);
        const suffix = tail.match(/^['’]?(?:nın|nin|nun|nün|ndan|nden|dan|den|ın|in|un|ün|na|ne|da|de|n)?\s*/iu)?.[0] || "";
        const afterSuffix = tail.slice(suffix.length);
        const parentheticalAlias = law.law_code === "AY"
          ? afterSuffix.match(/^\s*\(\s*Anayasa\s*\)\s*/iu)?.[0] || ""
          : "";
        const afterAliasDefinition = afterSuffix.slice(parentheticalAlias.length);
        const modifier = afterAliasDefinition.match(/^(?:(?:(?:\d{1,2}[./]\d{1,2}[./]\d{4}\s+(?:(?:gün|tarih)(?:lü|li)?|tarihinde(?:\s+yürürlüğe\s+giren)?)\s+)?\d{3,4}\s+sayılı\s+(?:yasa|kanun)(?:['’]?(?:yla|la|le)|\s+ile)\s+)?değiş(?:ik|tirilen|tırılan)\s+)/iu);
        const offset = suffix.length + parentheticalAlias.length + (modifier?.[0].length || 0);
        const windowText = tail.slice(offset);
        const articleTokens = extractArticleTokensFromContext(windowText, law.law_no);
        articleTokens.forEach((token) => {
          const parts = parseArticlePath(token.raw);
          const detectedLaw = resolveDetectedLaw(law, token.raw, parts, sourceText, articleStart + offset + token.index);
          if (parts) addDetectedLegalRef(refs, detectedLaw, parts, token.evidenceRaw || token.raw, sourceText, articleStart + offset + token.index);
        });
      }
    }
  }

  const amendedCodeAnaphoraRegex = new RegExp(`(?<![\\p{L}])(${LEGAL_CODE_PATTERN})(?![\\p{L}])\\.?\\s*(?:da|de)\\s+yapılan\\s+değişiklik[\\s\\S]{0,180}?\\b(?:anılan|aynı)\\s+(?:Yasa|Kanun)(?:nın|nin|nun|nün|ın|in|un|ün)?\\s+(${ARTICLE_PATH_PATTERN})\\s*(?:nci|ncı|ncu|ncü|inci|ıncı|uncu|üncü)?\\s*(?:maddesi[a-zçğıöşü]*|madde|mad\\.)`, "giu");
  while ((match = amendedCodeAnaphoraRegex.exec(sourceText)) !== null) {
    const law = lawByCode(match[1]);
    const parts = parseArticlePath(match[2]);
    if (law && parts) addDetectedLegalRef(refs, law, parts, match[0], sourceText, match.index);
  }

  const temporaryArticleAnaphoraRegex = /\bgeçici\s+(?:madde\s+)?(\d{1,4})(?:\s*\/\s*([0-9A-Za-zÇĞİÖŞÜçğıöşü]+(?:\s*[-/]\s*[0-9A-Za-zÇĞİÖŞÜçğıöşü]+)*))?\s*\.?\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde)?/giu;
  while ((match = temporaryArticleAnaphoraRegex.exec(sourceText)) !== null) {
    const previous = insertionTargetLawBefore(sourceText, match.index)
      || previousNumberedLawBefore(sourceText, match.index)
      || previousDetectedLawBefore(refs, sourceText, match.index);
    const parts = parseArticlePath(`GEÇİCİ-${match[1]}${match[2] ? `/${match[2].replace(/\s+/g, "")}` : ""}`);
    if (!previous?.law || !parts) continue;
    for (const [canonical, ref] of refs.entries()) {
      if (ref.article !== parts.article || String(ref.paragraph || "") !== String(parts.paragraph || "") || ref.law_no === previous.law.law_no) continue;
      const remainingEvidence = (ref.evidence || []).filter((item) => Math.abs(Number(item.start || 0) - match.index) > 8);
      if (!remainingEvidence.length) refs.delete(canonical);
      else refs.set(canonical, { ...ref, evidence: remainingEvidence });
    }
    addDetectedLegalRef(refs, previous.law, parts, match[0], sourceText, match.index);
    const sharedTemporary = collectSharedTemporaryArticleTokenAfter(sourceText, match.index + match[0].length);
    if (sharedTemporary) {
      const sharedParts = parseArticlePath(sharedTemporary.raw);
      if (sharedParts) addDetectedLegalRef(refs, previous.law, sharedParts, sharedTemporary.raw, sourceText, sharedTemporary.index);
    }
  }

  const temporaryArticlePairRegex = /\bgeçici\s+(?:madde\s+)?(\d{1,4})\s*\.?\s*(?:,|ve|ile)\s*(\d{1,4})\s*\.?\s*(?:maddeleri[a-zçğıöşü]*|maddeler[a-zçğıöşü]*)/giu;
  while ((match = temporaryArticlePairRegex.exec(sourceText)) !== null) {
    const previous = insertionTargetLawBefore(sourceText, match.index)
      || previousNumberedLawBefore(sourceText, match.index)
      || previousDetectedLawBefore(refs, sourceText, match.index);
    if (!previous?.law) continue;
    for (const article of [match[1], match[2]]) {
      const parts = parseArticlePath(`GEÇİCİ-${article}`);
      for (const [canonical, ref] of refs.entries()) {
        const isOrdinarySameLaw = ref.law_no === previous.law.law_no && ref.article === article;
        const isTemporaryWrongLaw = ref.law_no !== previous.law.law_no && ref.article === parts?.article;
        if (!isOrdinarySameLaw && !isTemporaryWrongLaw) continue;
        const remainingEvidence = (ref.evidence || []).filter((item) => {
          const position = Number(item.start || 0);
          return position < match.index - 8 || position > temporaryArticlePairRegex.lastIndex + 8;
        });
        if (!remainingEvidence.length) refs.delete(canonical);
        else refs.set(canonical, { ...ref, evidence: remainingEvidence });
      }
      if (parts) addDetectedLegalRef(refs, previous.law, parts, match[0], sourceText, match.index);
    }
  }

  const sameLawAnaphoraRegex = new RegExp(`\\b(?:Aynı|Ayni|Anılan|Anilan|Mezkur)\\s+(?:Kanun|Yasa)['’]?(?:un|ın|in|nun|nün|nın|nin)?\\s+(${ARTICLE_PATH_PATTERN})\\s*\\.?\\s*(?:maddesi[a-zçğıöşü]*|maddeler[a-zçğıöşü]*|madde|mad\\.|fıkrası[a-zçğıöşü]*|fıkra)?`, "giu");
  while ((match = sameLawAnaphoraRegex.exec(sourceText)) !== null) {
    const previous = previousDetectedLawBefore(refs, sourceText, match.index) || previousNumberedLawBefore(sourceText, match.index);
    const parts = parseArticlePath(match[1]);
    if (previous?.law && parts) addDetectedLegalRef(refs, previous.law, parts, match[0], sourceText, match.index);
  }

  return Array.from(refs.values());
}

function parseHfMevzuatAtifTag(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const compact = raw
    .replace(/\s+/g, "")
    .replace(/[–—]/g, "-")
    .replace(/[.,;]+$/g, "");
  const match = compact.match(/^(\d{3,4})\/(\d{1,4}(?:\/[0-9A-Za-zÇĞİÖŞÜçğıöşü.-]+)?)$/u);
  if (match) {
    const law = lawByNo(match[1]);
    const parts = parseArticlePath(match[2]);
    if (law && parts) return normalizeLegalRef({ ...law, ...parts, raw_reference: raw });
  }
  return parseLegalReferenceInput(raw);
}

function legalReferenceContextFromText(text, ref, rawReference = "") {
  const sourceText = String(text || "");
  if (!sourceText) return "";
  const normalized = normalizeLegalRef(ref);
  if (!normalized) return makeExcerpt(sourceText, rawReference, 360);
  const law = lawByNo(normalized.law_no) || normalized;
  const pathValue = formatArticlePath(normalized);
  const displayCode = normalized.law_code === "765TCK" ? "TCK" : normalized.law_code;
  const regexCandidates = [
    rawReference ? escapeRegExp(rawReference) : "",
    pathValue ? `\\b${escapeRegExp(displayCode)}\\b[\\s\\S]{0,90}?\\b${escapeRegExp(pathValue)}\\b` : "",
    normalized.article ? `\\b${escapeRegExp(displayCode)}\\b[\\s\\S]{0,90}?\\b${escapeRegExp(normalized.article)}\\b` : "",
    normalized.law_no && normalized.article ? `\\b${escapeRegExp(normalized.law_no)}\\s+sayılı[\\s\\S]{0,140}?\\b${escapeRegExp(normalized.article)}\\b` : "",
    pathValue ? `\\b${escapeRegExp(pathValue)}\\s*\\.?\\s*madd` : "",
    normalized.article ? `\\b${escapeRegExp(normalized.article)}\\s*\\.?\\s*madd` : ""
  ].filter(Boolean);
  for (const pattern of regexCandidates) {
    try {
      const match = sourceText.match(new RegExp(pattern, "iu"));
      if (match?.index >= 0) return contextSnippet(sourceText, match.index, 360);
    } catch {
      // Ignore malformed dynamic patterns and fall through to a generic excerpt.
    }
  }
  return makeExcerpt(sourceText, labelLegalRef(normalized) || rawReference || law.name, 360);
}

function extractLegalReferencesFromHfTags(row, text, options = {}) {
  const tags = Array.isArray(row?.mevzuat_atif) ? row.mevzuat_atif : [];
  const withContext = options.withContext !== false;
  return tags
    .map((tag, idx) => {
      const ref = parseHfMevzuatAtifTag(tag);
      const normalized = normalizeLegalRef(ref);
      if (!normalized) return null;
      return {
        ...normalized,
        raw_reference: String(tag || "").trim(),
        position: idx,
        context: withContext ? legalReferenceContextFromText(text, normalized, tag) : ""
      };
    })
    .filter(Boolean);
}

function mergeLegalReferenceCandidates(candidates) {
  const refs = new Map();
  (candidates || []).forEach((candidate) => {
    expandLegalRefRange(candidate).forEach((normalized) => {
      const canonical = canonicalLegalRef(normalized);
      if (!canonical) return;
      const current = refs.get(canonical);
      const merged = {
        ...normalized,
        canonical,
        label: labelLegalRef(normalized),
        raw_reference: candidate.raw_reference || current?.raw_reference || labelLegalRef(normalized),
        position: Number.isFinite(Number(candidate.position)) ? Number(candidate.position) : Number(current?.position || 0),
        context: candidate.context || current?.context || "",
        evidence: [...(current?.evidence || []), ...(candidate.evidence || [])]
      };
      if (!current || candidate.context || !current.context) refs.set(canonical, merged);
    });
  });
  return Array.from(refs.values());
}

function extractLegalReferencesFromHfRow(rowWrapper, options = {}) {
  const row = rowWrapper?.row || rowWrapper || {};
  const text = row.text || "";
  const tagRefs = extractLegalReferencesFromHfTags(row, text, {
    withContext: options.withContext !== false
  });
  if (options.tagsOnly) return mergeLegalReferenceCandidates(tagRefs);
  return mergeLegalReferenceCandidates([
    ...extractLegalReferences(text),
    ...tagRefs
  ]);
}

function baseCanonicalLegalRef(ref) {
  const normalized = normalizeLegalRef(ref);
  if (!normalized) return "";
  return [normalized.law_no, normalized.law_code, normalized.article]
    .map((item) => String(item || "").trim().toUpperCase())
    .filter(Boolean)
    .join(":");
}

function legalRefRelation(left, right) {
  const leftCanonical = canonicalLegalRef(left);
  const rightCanonical = canonicalLegalRef(right);
  if (!leftCanonical || !rightCanonical) return "none";
  if (leftCanonical === rightCanonical) return "exact";
  if (leftCanonical.startsWith(`${rightCanonical}:`) || rightCanonical.startsWith(`${leftCanonical}:`)) return "granularity";
  if (baseCanonicalLegalRef(left) && baseCanonicalLegalRef(left) === baseCanonicalLegalRef(right)) return "same_article";
  return "none";
}

function bestLegalRefRelation(ref, candidates) {
  let best = "none";
  for (const candidate of candidates || []) {
    const relation = legalRefRelation(ref, candidate);
    if (relation === "exact") return "exact";
    if (relation === "granularity") best = "granularity";
    if (relation === "same_article" && best === "none") best = "same_article";
  }
  return best;
}

function bestGranularLegalRef(ref, candidates) {
  const canonical = canonicalLegalRef(ref);
  if (!canonical) return null;
  return (candidates || []).find((candidate) => {
    const candidateCanonical = canonicalLegalRef(candidate);
    return candidateCanonical
      && candidateCanonical !== canonical
      && (candidateCanonical.startsWith(`${canonical}:`) || canonical.startsWith(`${candidateCanonical}:`));
  }) || null;
}

function hasExactLegalRef(ref, candidates) {
  const canonical = canonicalLegalRef(ref);
  return Boolean(canonical && (candidates || []).some((candidate) => canonicalLegalRef(candidate) === canonical));
}

function hasLegacyTckAmbiguity(text) {
  const sourceText = String(text || "");
  const hasOldTck = /\b765\s*(?:S\.?|sayılı)?[\s\S]{0,60}?(?:TCK|TÜRK\s+CEZA|MÜLGA)/iu.test(sourceText)
    || /\bTCK\s*\(M[ÜU]LGA\)/iu.test(sourceText)
    || /\bM[ÜU]LGA\s+TCK\b/iu.test(sourceText);
  const hasNewTck = /\b5237\s*(?:S\.?|sayılı)?[\s\S]{0,60}?(?:TCK|TÜRK\s+CEZA)/iu.test(sourceText)
    || /\bT[ÜU]RK\s+CEZA\s+KANUNU\b/iu.test(sourceText);
  return hasOldTck && hasNewTck;
}

function rawReferenceHasLawNumber(ref) {
  const normalized = normalizeLegalRef(ref);
  const raw = String(ref?.raw_reference || "");
  return Boolean(normalized?.law_no && new RegExp(`\\b${escapeRegExp(normalized.law_no)}\\b`, "u").test(raw));
}

function auditContextForRef(text, ref) {
  return legalReferenceContextFromText(text, ref, ref?.raw_reference || "")
    .replace(/\s+/g, " ")
    .toLocaleUpperCase("tr-TR");
}

function appendDetailedAuditFlags(flags, ref, sourceMethod, relation, comparisonRefs, text) {
  const normalized = normalizeLegalRef(ref);
  if (!normalized) return;
  const context = auditContextForRef(text, ref);
  const fullText = String(text || "").replace(/\s+/g, " ").toLocaleUpperCase("tr-TR");
  const auditScope = `${context} ${fullText}`;
  const lawNo = escapeRegExp(normalized.law_no);

  if (sourceMethod === "hf_tag") {
    const amendingLawPattern = new RegExp(`\\b${lawNo}\\s+say[ıi]l[ıi]\\s+(?:kanun|yasa)[\\s\\S]{0,90}?\\bdeğişik`, "iu");
    if (amendingLawPattern.test(auditScope)) {
      flags.push("possible_amending_law_proxy");
    }

    const amendedLawArticlePattern = new RegExp(`\\b${lawNo}\\s+say[ıi]l[ıi]\\s+(?:kanun|yasa)[\\s\\S]{0,110}?\\bdeğişik[\\s\\S]{0,80}?\\b(?:TCK|TCY|TÜRK\\s+CEZA)[\\s\\S]{0,80}?\\b${escapeRegExp(normalized.article)}\\b`, "iu");
    if (amendedLawArticlePattern.test(auditScope)) {
      flags.push("possible_amended_law_article_confusion");
    }
  }

  if (relation === "granularity") {
    const granular = bestGranularLegalRef(ref, comparisonRefs);
    const current = canonicalLegalRef(ref);
    const other = canonicalLegalRef(granular);
    if (current && other && other.startsWith(`${current}:`)) flags.push("hf_less_specific_than_rule_parser");
    if (current && other && current.startsWith(`${other}:`)) flags.push("hf_more_specific_than_rule_parser");
  }

  if (sourceMethod === "hf_tag" && relation === "none") {
    if (normalized.law_no === "5237") {
      const decisionDate = inferDecisionDateForLawContext(text);
      if (decisionDate && decisionDate < "2005-06-01" && /\bT\.?\s*C\.?\s*K\b/iu.test(auditScope)) {
        flags.push("possible_modern_tck_for_pre_2005_decision");
      }
    }
    if (new RegExp(`\\b\\d+[-/]${lawNo}\\s+say[ıi]l[ıi]\\s+(?:ilam|karar|hüküm|hukum|dosya)`, "iu").test(context)) {
      flags.push("possible_decision_number_confusion");
    }
    if (new RegExp(`\\b${lawNo}\\s+say[ıi]l[ıi]\\s+(?:kanun|yasa)(?:la|le|\\s+ile)?\\s+değişik`, "iu").test(auditScope)) {
      flags.push("possible_amending_law_proxy");
    }
    if (/(?:AYNI|ANILAN|MEZKUR)\s+(?:KANUN|YASA)/u.test(context)) {
      flags.push("same_law_anaphora");
    }
    if (/\b\d{1,4}\s*(?:VE\s+DEVAM[II]|VD\.?)\s+MADDE/u.test(context)) {
      flags.push("continuation_article_reference");
    }
    if (/\b(?:HUMK|CMUK|CMK|TCK|TCY|TMK)\s+MD\.?\s*\d/u.test(context)) {
      flags.push("abbrev_md_variant");
    }
    if (normalized.law_code === "TMK" || normalized.law_no === "4721") {
      flags.push("tmk_medeni_terror_ambiguity");
    }
  }
}

function citationWithAuditFields(ref, sourceMethod, comparisonRefs, text) {
  const relation = bestLegalRefRelation(ref, comparisonRefs);
  const flags = [];
  let qualityStatus = "needs_review";
  let confidence = "medium";
  let method = sourceMethod;

  if (relation === "exact") {
    method = "both";
    qualityStatus = "confirmed";
    confidence = "high";
  } else if (relation === "granularity") {
    method = "both";
    flags.push("granularity_mismatch");
  } else if (relation === "same_article") {
    method = "conflict";
    qualityStatus = "conflict";
    confidence = "review";
    flags.push("same_article_different_detail");
  } else if (sourceMethod === "hf_tag") {
    flags.push("not_found_by_rule_parser");
  } else {
    flags.push("missing_from_hf_tag");
  }

  appendDetailedAuditFlags(flags, ref, sourceMethod, relation, comparisonRefs, text);

  const normalized = normalizeLegalRef(ref);
  if (
    normalized
    && ["TCK", "765TCK"].includes(normalized.law_code)
    && hasLegacyTckAmbiguity(text)
    && !rawReferenceHasLawNumber(ref)
  ) {
    method = "conflict";
    qualityStatus = "conflict";
    confidence = "review";
    flags.push("legacy_tck_ambiguity");
  }

  return {
    ...ref,
    source_method: method,
    comparison_relation: relation === "granularity" ? "compatible_detail" : relation,
    confidence,
    quality_status: qualityStatus,
    conflict_flags: Array.from(new Set(flags)),
    audit_method: "hf_tag_vs_rule_parser_v1",
    audited_at: new Date().toISOString()
  };
}

function buildAuditedLegalReferencesForRow(rowWrapper, options = {}) {
  const row = rowWrapper?.row || rowWrapper || {};
  const text = row.text || "";
  const withContext = options.withContext !== false;
  const compact = Boolean(options.compact);
  const insertRuleOnly = Boolean(options.insertRuleOnly);
  const hfRefs = mergeLegalReferenceCandidates(extractLegalReferencesFromHfTags(row, text, { withContext }));
  const ruleRefs = mergeLegalReferenceCandidates(extractLegalReferences(text));
  const citations = [];
  const suggestions = [];
  const stats = {
    hf_refs: hfRefs.length,
    rule_refs: ruleRefs.length,
    exact_matches: 0,
    granularity_mismatches: 0,
    same_article_conflicts: 0,
    hf_only: 0,
    rule_only: 0,
    needs_review: 0,
    conflicts: 0
  };

  hfRefs.forEach((ref) => {
    const audited = citationWithAuditFields(ref, "hf_tag", ruleRefs, text);
    if (compact) audited.context = "";
    citations.push(audited);
  });

  ruleRefs
    .filter((ref) => !hasExactLegalRef(ref, hfRefs))
    .forEach((ref) => {
      const audited = citationWithAuditFields(ref, "rule_based", hfRefs, text);
      if (compact) audited.context = "";
      suggestions.push(audited);
      if (insertRuleOnly) citations.push(audited);
    });

  const auditItems = insertRuleOnly ? citations : [...citations, ...suggestions];
  auditItems.forEach((citation) => {
    const flags = Array.isArray(citation.conflict_flags) ? citation.conflict_flags : [];
    if (citation.source_method === "both" && citation.quality_status === "confirmed") stats.exact_matches += 1;
    if (flags.includes("granularity_mismatch")) stats.granularity_mismatches += 1;
    if (flags.includes("same_article_different_detail")) stats.same_article_conflicts += 1;
    if (flags.includes("not_found_by_rule_parser")) stats.hf_only += 1;
    if (flags.includes("missing_from_hf_tag")) stats.rule_only += 1;
    if (citation.quality_status === "needs_review") stats.needs_review += 1;
    if (citation.quality_status === "conflict") stats.conflicts += 1;
  });

  return { citations, stats, suggestions };
}

function extractTckCodes(text) {
  const refs = extractLegalReferences(text);
  const codes = new Set();
  refs
    .filter((ref) => ref.law_no === "5237" && ref.law_code === "TCK")
    .forEach((ref) => {
      const full = formatArticlePath(ref);
      if (full) codes.add(full);
      if (ref.article) codes.add(ref.article);
    });
  return Array.from(codes);
}

function makeExcerpt(text, query, maxLength = 520) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const q = String(query || "").replace(/^TCK\s*/i, "").trim();
  const lower = clean.toLowerCase();
  const idx = q ? lower.indexOf(q.toLowerCase()) : -1;
  const start = Math.max(0, (idx >= 0 ? idx : 0) - 120);
  const excerpt = clean.slice(start, start + maxLength);
  return `${start > 0 ? "..." : ""}${excerpt}${start + maxLength < clean.length ? "..." : ""}`;
}

async function getTckTitleForSearch(tckCode) {
  const normalized = normalizeTckCode(tckCode);
  if (!normalized) return "";
  const exact = await get("SELECT short_desc FROM tck_definitions WHERE code = ?", [normalized]);
  if (exact?.short_desc) return exact.short_desc;
  const root = rootTckCode(normalized);
  const rootRow = await get("SELECT short_desc FROM tck_definitions WHERE code = ?", [root]);
  return rootRow?.short_desc || "";
}

function buildDeepSearchQueries(query, legalRef, tckTitle) {
  const ref = normalizeLegalRef(legalRef);
  if (!ref) return Array.from(new Set([String(query || "").trim()].filter(Boolean)));
  const law = lawByNo(ref.law_no) || lawByCode(ref.law_code) || ref;
  const pathValue = formatArticlePath(ref);
  const article = ref.article;
  const paragraph = ref.paragraph;
  const subparagraph = ref.subparagraph;
  const paragraphDot = paragraph ? `${article}. maddesinin ${paragraph}. fıkrası` : "";
  const paragraphSlash = paragraph ? `${article}/${paragraph}` : "";
  const dottedSub = paragraph && subparagraph ? `${article}/${paragraph}.${String(subparagraph).toLowerCase()}` : "";
  const title = String(tckTitle || "").trim();
  return Array.from(new Set([
    query,
    labelLegalRef(ref),
    `${law.law_no}/${pathValue}`,
    `${law.law_no} sayılı ${law.law_code} ${pathValue}`,
    `${law.law_no} sayılı ${law.name} ${article}. madde`,
    `${law.law_no} sayılı Kanun ${pathValue}`,
    `${law.law_no} sayılı Yasa ${pathValue}`,
    `${law.law_code}'nın ${article}. maddesi`,
    `${law.law_code} ${article}. madde`,
    `${law.name}'nun ${article}. maddesi`,
    paragraphSlash ? `${law.law_code} ${paragraphSlash}` : "",
    paragraphDot ? `${law.law_code}'nın ${paragraphDot}` : "",
    paragraphDot ? `${law.law_no} sayılı Kanunun ${paragraphDot}` : "",
    dottedSub ? `${law.law_code} ${dottedSub}` : "",
    dottedSub ? `${law.law_no} sayılı Kanun ${dottedSub}` : "",
    title ? `${title}` : "",
    article && title ? `${article}. madde ${title}` : "",
    article && title ? `${law.law_code} ${article} ${title}` : ""
  ].map((item) => String(item || "").trim()).filter(Boolean)));
}

async function hfErrorText(response) {
  try {
    const payload = await response.clone().json();
    return payload?.error || JSON.stringify(payload);
  } catch {
    try {
      return await response.clone().text();
    } catch {
      return "";
    }
  }
}

function isTransientHfError(status, detail) {
  const text = String(detail || "").toLowerCase();
  return status >= 500 || text.includes("loading") || text.includes("rebuilt") || text.includes("corrupted");
}

class TransientDeepSearchError extends Error {
  constructor(message) {
    super(message);
    this.name = "TransientDeepSearchError";
    this.isTransient = true;
  }
}

function legalRefForJob(job) {
  const fromStructured = normalizeLegalRef({
    law_no: job.law_no,
    law_code: job.law_code,
    article: job.article,
    paragraph: job.paragraph,
    subparagraph: job.subparagraph
  });
  if (fromStructured) return fromStructured;
  const fromCanonical = parseLegalReferenceInput(job.canonical_ref || "");
  if (fromCanonical) return fromCanonical;
  if (job.tck_code) return parseLegalReferenceInput(`TCK ${job.tck_code}`, { defaultLawCode: "TCK" });
  return parseLegalReferenceInput(job.query || "");
}

async function upsertLegalReferenceFromHfRow(rowWrapper, query, legalRef) {
  const row = rowWrapper?.row || {};
  const text = row.text || "";
  const hfId = row.id || `${row.source || "hf"}:${row.document_id || rowWrapper?.row_idx || crypto.randomUUID()}`;
  const requestedRef = normalizeLegalRef(legalRef);
  const detectedRefs = extractLegalReferencesFromHfRow(rowWrapper);
  if (requestedRef) detectedRefs.push({ ...requestedRef, canonical: canonicalLegalRef(requestedRef), label: labelLegalRef(requestedRef) });

  const lawRefStrings = new Set();
  const detectedCodes = new Set();
  detectedRefs.forEach((ref) => {
    const normalized = normalizeLegalRef(ref);
    const canonical = canonicalLegalRef(normalized);
    const label = labelLegalRef(normalized);
    if (canonical) lawRefStrings.add(canonical);
    if (label) lawRefStrings.add(label);
    if (ref.raw_reference) lawRefStrings.add(String(ref.raw_reference));
    if (normalized?.law_no === "5237" && normalized?.law_code === "TCK") {
      const pathValue = formatArticlePath(normalized);
      if (pathValue) detectedCodes.add(pathValue);
      if (normalized.article) detectedCodes.add(normalized.article);
    }
  });
  const now = new Date().toISOString();

  await run(
    `INSERT INTO legal_references
      (id, hf_id, source, document_id, court, esas_no, karar_no, karar_tarihi, year, month, text_len, masked_count, raw_sha256, detected_law_refs, detected_tck_codes, short_preview, indexed_level, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(hf_id) DO UPDATE SET
      source = excluded.source,
      document_id = excluded.document_id,
      court = excluded.court,
      esas_no = excluded.esas_no,
      karar_no = excluded.karar_no,
      karar_tarihi = excluded.karar_tarihi,
      year = excluded.year,
      month = excluded.month,
      text_len = excluded.text_len,
      masked_count = excluded.masked_count,
      raw_sha256 = excluded.raw_sha256,
      detected_law_refs = excluded.detected_law_refs,
      detected_tck_codes = excluded.detected_tck_codes,
      short_preview = excluded.short_preview,
      indexed_level = excluded.indexed_level`,
    [
      crypto.randomUUID(),
      hfId,
      row.source || "",
      row.document_id || "",
      row.court || "",
      row.esas_no || "",
      row.karar_no || "",
      row.karar_tarihi || "",
      Number(row.year || 0),
      Number(row.month || 0),
      Number(row.text_len || String(text).length || 0),
      Number(row.masked_count || 0),
      row.raw_sha256 || "",
      JSON.stringify(Array.from(lawRefStrings)),
      JSON.stringify(Array.from(detectedCodes)),
      makeExcerpt(text, query || labelLegalRef(requestedRef)),
      "deep_search",
      now
    ]
  );

  return await get("SELECT id FROM legal_references WHERE hf_id = ?", [hfId]);
}

function legalRefMatchesTarget(ref, targetRef) {
  const canonical = canonicalLegalRef(ref);
  const target = canonicalLegalRef(targetRef);
  if (!canonical || !target) return false;
  return canonical === target || canonical.startsWith(`${target}:`);
}

async function fetchHfRowsPage(config, offset, length) {
  const url = new URL("https://datasets-server.huggingface.co/rows");
  url.searchParams.set("dataset", HF_DATASET);
  url.searchParams.set("config", config || HF_CONFIG);
  url.searchParams.set("split", HF_SPLIT);
  url.searchParams.set("offset", String(offset || 0));
  url.searchParams.set("length", String(length || 100));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  return fetch(url, { signal: controller.signal })
    .catch((err) => {
      if (err?.name === "AbortError") {
        throw new TransientDeepSearchError("Hugging Face rows servisi zaman aşımına uğradı.");
      }
      throw err;
    })
    .finally(() => clearTimeout(timer));
}

async function upsertSupabaseDecisionAndCitations(rowWrapper, citations, query = "") {
  if (!isSupabaseWriteEnabled()) {
    throw new Error("Supabase write key is not configured.");
  }
  const row = rowWrapper?.row || {};
  const text = row.text || "";
  const hfId = row.id || `${row.source || "hf"}:${row.document_id || rowWrapper?.row_idx || crypto.randomUUID()}`;
  const decisionPayload = {
    hf_id: hfId,
    source: row.source || "",
    document_id: row.document_id || "",
    court: row.court || "",
    esas_no: row.esas_no || "",
    karar_no: row.karar_no || "",
    karar_tarihi: row.karar_tarihi || null,
    year: Number(row.year || 0) || null,
    month: Number(row.month || 0) || null,
    text_len: Number(row.text_len || String(text).length || 0) || null,
    masked_count: Number(row.masked_count || 0) || 0,
    raw_sha256: row.raw_sha256 || "",
    short_preview: makeExcerpt(text, query || hfId, 520),
    indexed_at: new Date().toISOString()
  };
  const decisionRows = await supabaseRest("/court_decisions?on_conflict=hf_id", {
    method: "POST",
    write: true,
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: [decisionPayload]
  });
  const decision = Array.isArray(decisionRows) ? decisionRows[0] : null;
  if (!decision?.id) return { decisions_indexed: 0, citations_indexed: 0 };

  const seen = new Set();
  const citationPayload = citations
    .map((citation, idx) => {
      const ref = normalizeLegalRef(citation);
      const canonical = canonicalLegalRef(ref);
      if (!canonical) return null;
      const rawReference = String(citation.raw_reference || labelLegalRef(ref) || canonical);
      const key = `${canonical}|${rawReference}`;
      if (seen.has(key)) return null;
      seen.add(key);
      return {
        decision_id: decision.id,
        hf_id: hfId,
        law_no: ref.law_no,
        law_code: ref.law_code,
        law_name: ref.law_name || lawByNo(ref.law_no)?.name || "",
        article: ref.article,
        paragraph: ref.paragraph || "",
        subparagraph: ref.subparagraph || "",
        canonical_ref: canonical,
        raw_reference: rawReference,
        context: citation.context || makeExcerpt(text, rawReference, 360),
        position: Number(citation.position || idx) || 0
      };
    })
    .filter(Boolean);

  if (!citationPayload.length) return { decisions_indexed: 1, citations_indexed: 0 };

  const conflict = new URLSearchParams({ on_conflict: "decision_id,canonical_ref,raw_reference" });
  await supabaseRest(`/legal_citations?${conflict.toString()}`, {
    method: "POST",
    write: true,
    headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
    body: citationPayload
  });
  return { decisions_indexed: 1, citations_indexed: citationPayload.length };
}

async function upsertSupabaseDecisionCitationBatch(rowCitationPairs, query = "", options = {}) {
  if (!isSupabaseWriteEnabled()) {
    throw new Error("Supabase write key is not configured.");
  }
  const compact = Boolean(options.compact);
  const includeAuditFields = Boolean(options.auditRules);

  const pairs = (rowCitationPairs || [])
    .map((pair) => ({
      rowWrapper: pair.rowWrapper,
      row: pair.rowWrapper?.row || {},
      citations: Array.isArray(pair.citations) ? pair.citations : []
    }));

  if (!pairs.length) return { decisions_indexed: 0, citations_indexed: 0 };

  const decisionPayload = pairs.map(({ rowWrapper, row }) => {
    const text = row.text || "";
    const hfId = row.id || `${row.source || "hf"}:${row.document_id || rowWrapper?.row_idx || crypto.randomUUID()}`;
    return {
      hf_id: hfId,
      source: row.source || "",
      document_id: row.document_id || "",
      court: row.court || "",
      esas_no: row.esas_no || "",
      karar_no: row.karar_no || "",
      karar_tarihi: row.karar_tarihi || null,
      year: Number(row.year || 0) || null,
      month: Number(row.month || 0) || null,
      text_len: Number(row.text_len || String(text).length || 0) || null,
      masked_count: Number(row.masked_count || 0) || 0,
      raw_sha256: row.raw_sha256 || "",
      short_preview: compact ? "" : makeExcerpt(text, query || hfId, 520),
      indexed_at: new Date().toISOString()
    };
  });

  const decisionRows = await supabaseRest("/court_decisions?on_conflict=hf_id", {
    method: "POST",
    write: true,
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: decisionPayload
  });

  const decisionIdByHfId = new Map(
    (Array.isArray(decisionRows) ? decisionRows : [])
      .filter((decision) => decision?.hf_id && decision?.id)
      .map((decision) => [decision.hf_id, decision.id])
  );

  const seen = new Set();
  const citationPayload = [];

  if (includeAuditFields) {
    await deleteSupabaseCitationAuditsForDecisions(Array.from(decisionIdByHfId.values()));
  }

  for (const { rowWrapper, row, citations } of pairs) {
    const text = row.text || "";
    const hfId = row.id || `${row.source || "hf"}:${row.document_id || rowWrapper?.row_idx || ""}`;
    const decisionId = decisionIdByHfId.get(hfId);
    if (!decisionId) continue;

    citations.forEach((citation, idx) => {
      const ref = normalizeLegalRef(citation);
      const canonical = canonicalLegalRef(ref);
      if (!canonical) return;
      const rawReference = String(citation.raw_reference || labelLegalRef(ref) || canonical);
      const key = `${decisionId}|${canonical}|${rawReference}`;
      if (seen.has(key)) return;
      seen.add(key);
      const payload = {
        decision_id: decisionId,
        hf_id: hfId,
        law_no: ref.law_no,
        law_code: ref.law_code,
        law_name: ref.law_name || lawByNo(ref.law_no)?.name || "",
        article: ref.article,
        paragraph: ref.paragraph || "",
        subparagraph: ref.subparagraph || "",
        canonical_ref: canonical,
        raw_reference: rawReference,
        context: compact ? "" : citation.context || makeExcerpt(text, rawReference, 360),
        position: Number(citation.position || idx) || 0
      };
      if (includeAuditFields) {
        payload.source_method = citation.source_method || "rule_based";
        payload.confidence = citation.confidence || "medium";
        payload.quality_status = citation.quality_status || "needs_review";
        payload.conflict_flags = Array.isArray(citation.conflict_flags) ? citation.conflict_flags : [];
        payload.audit_method = citation.audit_method || "hf_tag_vs_rule_parser_v1";
        payload.audited_at = citation.audited_at || new Date().toISOString();
      }
      citationPayload.push(payload);
    });
  }

  if (citationPayload.length) {
    const conflict = new URLSearchParams({ on_conflict: "decision_id,canonical_ref,raw_reference" });
    await supabaseRest(`/legal_citations?${conflict.toString()}`, {
      method: "POST",
      write: true,
      headers: { Prefer: `${includeAuditFields ? "resolution=merge-duplicates" : "resolution=ignore-duplicates"},return=minimal` },
      body: citationPayload
    });
  }

  return {
    decisions_indexed: decisionIdByHfId.size,
    citations_indexed: citationPayload.length
  };
}

async function scanHfRowsBatch({ config = "yargitay", offset = 0, length = 100, targetRef = null, query = "", dryRun = false, compact = false, tagsOnly = false, ruleAudit = false, insertRuleOnly = false, onlyHfIds = [] }) {
  const response = await fetchHfRowsPage(config, offset, length);
  if (!response.ok) {
    const detail = await hfErrorText(response);
    throw new Error(`Hugging Face rows servisi yanıt vermedi (${response.status}${detail ? `: ${detail}` : ""}).`);
  }
  const payload = await response.json();
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  let decisionsIndexed = 0;
  let citationsIndexed = 0;
  let rowsWithCitations = 0;
  let rowsMatchedTarget = 0;
  const onlyHfIdSet = new Set((Array.isArray(onlyHfIds) ? onlyHfIds : [])
    .map((item) => String(item || "").trim())
    .filter(Boolean));
  const matchedHfIds = [];
  const matchedPreview = [];
  const rowsToStore = [];
  const auditStats = {
    hf_refs: 0,
    rule_refs: 0,
    exact_matches: 0,
    granularity_mismatches: 0,
    same_article_conflicts: 0,
    hf_only: 0,
    rule_only: 0,
    needs_review: 0,
    conflicts: 0
  };

  for (const rowWrapper of rows) {
    const row = rowWrapper?.row || {};
    const hfId = row.id || `${row.source || "hf"}:${row.document_id || rowWrapper?.row_idx || ""}`;
    if (onlyHfIdSet.size && !onlyHfIdSet.has(hfId)) continue;
    if (onlyHfIdSet.size) matchedHfIds.push(hfId);
    const auditResult = ruleAudit
      ? buildAuditedLegalReferencesForRow(rowWrapper, { compact, withContext: !compact, insertRuleOnly })
      : null;
    const citations = auditResult
      ? auditResult.citations
      : extractLegalReferencesFromHfRow(rowWrapper, {
        tagsOnly,
        withContext: !compact
      });
    if (auditResult?.stats) {
      Object.keys(auditStats).forEach((key) => {
        auditStats[key] += Number(auditResult.stats[key] || 0);
      });
    }
    const auditSuggestions = auditResult?.suggestions || [];
    if (citations.length) rowsWithCitations += 1;
    const matchesTarget = targetRef
      ? [...citations, ...auditSuggestions].some((citation) => legalRefMatchesTarget(citation, targetRef))
      : true;
    if (!matchesTarget) continue;
    rowsMatchedTarget += 1;
    if (dryRun) {
      matchedPreview.push({
        hf_id: row.id || "",
        source: row.source || config,
        court: row.court || "",
        esas_no: row.esas_no || "",
        karar_no: row.karar_no || "",
        karar_tarihi: row.karar_tarihi || "",
        mevzuat_atif: Array.isArray(row.mevzuat_atif) ? row.mevzuat_atif : [],
        detected_refs: citations.map((citation) => ({
          canonical_ref: canonicalLegalRef(citation),
          label: labelLegalRef(citation),
          raw_reference: citation.raw_reference || "",
          source_method: citation.source_method || "",
          confidence: citation.confidence || "",
          quality_status: citation.quality_status || "",
          conflict_flags: citation.conflict_flags || []
        })),
        audit_suggestions: auditSuggestions.slice(0, 12).map((citation) => ({
          canonical_ref: canonicalLegalRef(citation),
          label: labelLegalRef(citation),
          raw_reference: citation.raw_reference || "",
          source_method: citation.source_method || "",
          confidence: citation.confidence || "",
          quality_status: citation.quality_status || "",
          conflict_flags: citation.conflict_flags || []
        }))
      });
      continue;
    }
    rowsToStore.push({ rowWrapper, citations });
  }

  if (!dryRun && rowsToStore.length) {
    const stored = await upsertSupabaseDecisionCitationBatch(rowsToStore, query, { compact, auditRules: ruleAudit });
    decisionsIndexed += stored.decisions_indexed;
    citationsIndexed += stored.citations_indexed;
  }

  return {
    config,
    offset,
    next_offset: offset + rows.length,
    rows_scanned: rows.length,
    rows_with_citations: rowsWithCitations,
    rows_matched_target: rowsMatchedTarget,
    decisions_indexed: decisionsIndexed,
    citations_indexed: citationsIndexed,
    rule_audit: ruleAudit,
    insert_rule_only: insertRuleOnly,
    only_hf_ids: onlyHfIdSet.size,
    matched_hf_ids: matchedHfIds,
    audit_stats: auditStats,
    dry_run: dryRun,
    matched_preview: matchedPreview.slice(0, 20)
  };
}

async function processDeepSearchJob(job) {
  const legalRef = legalRefForJob(job);
  const tckCode = legalRef?.law_no === "5237" && legalRef?.law_code === "TCK"
    ? formatArticlePath(legalRef)
    : normalizeTckCode(job.tck_code || "");
  const rootCode = tckCode ? rootTckCode(tckCode) : legalRef?.article || "";
  const query = job.query || (legalRef ? labelLegalRef(legalRef) : "");
  const tckTitle = tckCode ? await getTckTitleForSearch(tckCode) : "";
  const storedPlan = parseJsonField(job.query_plan, []);
  const queryCandidates = storedPlan.length ? storedPlan : buildDeepSearchQueries(query, legalRef, tckTitle);
  let activeQuery = query;
  const startedAt = new Date().toISOString();

  if (legalRef && isSupabaseReadEnabled()) {
    try {
      const indexed = await fetchSupabaseLegalReferences({ legalRef, query, limit: 250 });
      if (indexed.length) {
        const uniqueDecisionCount = new Set(indexed.map((row) => row.hf_id || row.document_id || row.id).filter(Boolean)).size || indexed.length;
        const indexedMessage = indexed.length === uniqueDecisionCount
          ? `${uniqueDecisionCount} karar yerel mevzuat indeksinden bulundu. Hugging Face canlı aramasına gerek kalmadı.`
          : `${uniqueDecisionCount} karar (${indexed.length} mevzuat atfı) yerel mevzuat indeksinden bulundu. Hugging Face canlı aramasına gerek kalmadı.`;
        await run(
          "UPDATE deep_search_jobs SET status = ?, progress_percent = ?, estimated_seconds = ?, matched_count = ?, started_at = ?, finished_at = ?, next_attempt_at = ?, status_message = ?, canonical_ref = ?, query_plan = ?, error = ? WHERE id = ?",
          [
            "completed",
            100,
            0,
            uniqueDecisionCount,
            startedAt,
            new Date().toISOString(),
            "",
            indexedMessage,
            canonicalLegalRef(legalRef),
            JSON.stringify(queryCandidates),
            "",
            job.id
          ]
        );
        return;
      }
    } catch (err) {
      console.warn("Supabase indexed lookup before deep search failed:", err.message);
    }
  }

  await run(
    "UPDATE deep_search_jobs SET status = ?, progress_percent = ?, status_message = ?, started_at = ?, last_attempt_at = ?, next_attempt_at = ?, error = ?, canonical_ref = ?, query_plan = ? WHERE id = ?",
    [
      "running",
      2,
      "Hugging Face arama indeksi mevzuat atfı varyasyonlarıyla sorgulanıyor.",
      startedAt,
      startedAt,
      "",
      "",
      canonicalLegalRef(legalRef),
      JSON.stringify(queryCandidates),
      job.id
    ]
  );

  let matchedCount = 0;
  let totalRows = null;
  let totalPages = DEEP_SEARCH_MAX_PAGES;

  for (let page = 0; page < totalPages; page += 1) {
    const offset = page * DEEP_SEARCH_PAGE_SIZE;
    let response = await fetchHfSearchPage(activeQuery, offset, DEEP_SEARCH_PAGE_SIZE);
    let lastErrorDetail = "";
    if (!response.ok) lastErrorDetail = await hfErrorText(response);

    if (!response.ok && page === 0) {
      let fallbackWorked = false;
      for (const candidate of queryCandidates) {
        if (candidate === activeQuery) continue;
        activeQuery = candidate;
        const fallbackMessage = tckTitle
          ? `İlk sorgu yanıt vermedi. Alternatif sorgu deneniyor: ${activeQuery}`
          : `İlk sorgu yanıt vermedi. Alternatif mevzuat atfı deneniyor: ${activeQuery}`;
        await run(
          "UPDATE deep_search_jobs SET progress_percent = ?, status_message = ? WHERE id = ?",
          [5, fallbackMessage, job.id]
        );
        response = await fetchHfSearchPage(activeQuery, offset, DEEP_SEARCH_PAGE_SIZE);
        if (response.ok) {
          fallbackWorked = true;
          break;
        }
        lastErrorDetail = await hfErrorText(response);
      }
      const rootFallback = legalRef?.law_code && rootCode ? `${legalRef.law_code} ${rootCode}` : "";
      if (!fallbackWorked && rootFallback && activeQuery !== rootFallback) {
        activeQuery = rootFallback;
      }
    }

    if (!response.ok && isTransientHfError(response.status, lastErrorDetail)) {
      await run(
        "UPDATE deep_search_jobs SET progress_percent = ?, estimated_seconds = ?, status_message = ? WHERE id = ?",
        [
          8,
          600,
          "Hugging Face arama indeksi şu an hazırlanıyor veya geçici hata veriyor. Birkaç dakika sonra yeniden deneyebilirsiniz.",
          job.id
        ]
      );
    }
    if (!response.ok) {
      const message = `Hugging Face arama servisi yanıt vermedi (${response.status}${lastErrorDetail ? `: ${lastErrorDetail}` : ""}).`;
      if (isTransientHfError(response.status, lastErrorDetail)) {
        throw new TransientDeepSearchError(message);
      }
      throw new Error(message);
    }
    const payload = await response.json();
    const rows = Array.isArray(payload.rows) ? payload.rows : [];

    if (totalRows === null) {
      totalRows = Number(payload.num_rows_total || rows.length || 0);
      totalPages = Math.min(DEEP_SEARCH_MAX_PAGES, Math.max(1, Math.ceil(totalRows / DEEP_SEARCH_PAGE_SIZE)));
    }

    for (const resultRow of rows) {
      const ref = await upsertLegalReferenceFromHfRow(resultRow, activeQuery, legalRef);
      if (!ref?.id) continue;
      matchedCount += 1;
      await run(
        `INSERT INTO deep_search_matches
          (id, job_id, legal_reference_id, matched_terms, score, excerpt)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          job.id,
          ref.id,
          JSON.stringify([activeQuery, query, canonicalLegalRef(legalRef), labelLegalRef(legalRef), tckCode].filter(Boolean)),
          0,
          makeExcerpt(resultRow?.row?.text || "", activeQuery || tckCode, 360)
        ]
      );
    }

    const progress = Math.min(95, Math.round(((page + 1) / totalPages) * 90) + 5);
    const remainingPages = Math.max(0, totalPages - page - 1);
    await run(
      "UPDATE deep_search_jobs SET progress_percent = ?, estimated_seconds = ?, matched_count = ?, status_message = ? WHERE id = ?",
      [
        progress,
        remainingPages * 8,
        matchedCount,
        `${page + 1}/${totalPages} sayfa tarandı (${activeQuery}). Hugging Face toplam ${totalRows || 0} olası eşleşme bildirdi.`,
        job.id
      ]
    );

    if (!rows.length) break;
  }

  await run(
    "UPDATE deep_search_jobs SET status = ?, progress_percent = ?, estimated_seconds = ?, matched_count = ?, finished_at = ?, next_attempt_at = ?, status_message = ? WHERE id = ?",
    [
      "completed",
      100,
      0,
      matchedCount,
      new Date().toISOString(),
      "",
      `${matchedCount} karar indekse eklendi. İlk aşamada ${DEEP_SEARCH_MAX_PAGES} sayfa sınırı uygulanır.`,
      job.id
    ]
  );
}

function fetchHfSearchPage(query, offset, length) {
  const url = new URL("https://datasets-server.huggingface.co/search");
  url.searchParams.set("dataset", HF_DATASET);
  url.searchParams.set("config", HF_CONFIG);
  url.searchParams.set("split", HF_SPLIT);
  url.searchParams.set("query", query);
  url.searchParams.set("offset", String(offset));
  url.searchParams.set("length", String(length));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  return fetch(url, { signal: controller.signal })
    .catch((err) => {
      if (err?.name === "AbortError") {
        throw new TransientDeepSearchError("Hugging Face arama servisi zaman aşımına uğradı. Dış indeks hazırlanıyor olabilir.");
      }
      throw err;
    })
    .finally(() => clearTimeout(timer));
}

async function runDeepSearchWorkerOnce() {
  if (!DEEP_SEARCH_WORKER_ENABLED || deepSearchWorkerRunning) return;
  deepSearchWorkerRunning = true;
  try {
    const queuedJobs = await all(
      "SELECT * FROM deep_search_jobs WHERE status = ? ORDER BY started_at ASC LIMIT 10",
      ["queued"]
    );
    const nowMs = Date.now();
    const job = queuedJobs.find((candidate) => {
      const retryCount = Number(candidate.retry_count || 0);
      if (retryCount >= DEEP_SEARCH_MAX_RETRIES) return true;
      const nextAttempt = candidate.next_attempt_at ? Date.parse(candidate.next_attempt_at) : 0;
      if (nextAttempt && nowMs < nextAttempt) return false;
      const lastAttempt = candidate.last_attempt_at ? Date.parse(candidate.last_attempt_at) : 0;
      return !lastAttempt || nowMs - lastAttempt >= DEEP_SEARCH_RETRY_SECONDS * 1000;
    });
    if (job) {
      await processDeepSearchJob(job);
    }
  } catch (err) {
    console.error("Deep search worker error:", err);
    const running = await get("SELECT * FROM deep_search_jobs WHERE status = ? ORDER BY started_at DESC LIMIT 1", ["running"]);
    if (running) {
      const matchedCount = Number(running.matched_count || 0);
      if (matchedCount > 0) {
        await run(
          "UPDATE deep_search_jobs SET status = ?, progress_percent = ?, estimated_seconds = ?, next_attempt_at = ?, status_message = ?, error = ?, finished_at = ? WHERE id = ?",
          [
            "completed",
            100,
            0,
            "",
            `${matchedCount} karar indekse eklendi. Hugging Face sonraki sayfada yanıt vermedi; kayıtlı sonuçlar kullanılabilir.`,
            err.message || String(err),
            new Date().toISOString(),
            running.id
          ]
        );
      } else {
        const retryCount = Number(running.retry_count || 0) + 1;
        if (err.isTransient) {
          await run(
            "UPDATE deep_search_jobs SET status = ?, progress_percent = ?, estimated_seconds = ?, retry_count = ?, next_attempt_at = ?, status_message = ?, error = ?, finished_at = ? WHERE id = ?",
            [
              "source_unavailable",
              Math.max(Number(running.progress_percent || 0), 8),
              0,
              retryCount,
              "",
              "Hugging Face dataset arama indeksi şu an sorgu kabul etmiyor. Bu arama dış kaynağa bağlı olduğu için bekletilmedi; daha sonra tekrar deneyebilir veya yerel indeks kurulabilir.",
              err.message || String(err),
              new Date().toISOString(),
              running.id
            ]
          );
        } else {
          const message = err.message && err.message.includes("Hugging Face")
            ? err.message
            : "Derin arama hata verdi.";
          await run(
            "UPDATE deep_search_jobs SET status = ?, progress_percent = ?, estimated_seconds = ?, retry_count = ?, next_attempt_at = ?, status_message = ?, error = ?, finished_at = ? WHERE id = ?",
            [
              "failed",
              Math.max(Number(running.progress_percent || 0), 8),
              0,
              retryCount,
              "",
              message,
              err.message || String(err),
              new Date().toISOString(),
              running.id
            ]
          );
        }
      }
    }
  } finally {
    deepSearchWorkerRunning = false;
  }
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.post("/api/login", (req, res) => {
  if (!adminConfigured()) return res.sendStatus(503);
  const { username, password } = req.body || {};
  if (username !== ADMIN_USER || password !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Invalid credentials" });
  }
  const token = signToken("admin");
  res.setHeader(
    "Set-Cookie",
    `${AUTH_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax`
  );
  res.json({ ok: true });
});

app.post("/api/logout", (req, res) => {
  res.setHeader("Set-Cookie", `${AUTH_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => {
  res.json({ authed: isAuthed(req) });
});

// Public pages must never include drafts, even with an editor's session cookie.
app.use("/api/admin", (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

function editorialRead(path, handler) {
  app.get("/api/" + path, (req, res) => {
    res.set("Cache-Control", "no-store");
    return handler(req, res, false);
  });
  app.get("/api/admin/" + path, requireAuthApi, (req, res) => handler(req, res, true));
}

const published = "COALESCE(p.is_draft, 0) = 0";
const publishedOwner = "EXISTS (SELECT 1 FROM people p WHERE p.id = actions.person_id AND " + published + ")";

function visibleReferences(rows) {
  const ids = new Set(rows.map(p => p.id));
  const names = new Set(rows.map(p => p.name.trim().toLocaleLowerCase("tr")));
  return values => {
    const items = Array.isArray(values) ? values : typeof values === "string" ? values.split(",") : [];
    return items.filter(item => {
      if (item?.personId || item?.id) return ids.has(item.personId || item.id);
      const ref = String(item?.name || item || "").trim();
      return ids.has(ref) || names.has(ref.toLocaleLowerCase("tr"));
    });
  };
}

function publicPeople(rows, refs) {
  return rows.map(p => ({
    ...p,
    related_profiles: refs(p.related_profiles),
    hierarchy: {
      superiors: refs(p.hierarchy?.superiors),
      subordinates: refs(p.hierarchy?.subordinates)
    },
    accusations: p.accusations.map(a => ({...a, mentionedNames: refs(a.mentionedNames)}))
  }));
}

editorialRead("cases", async (req, res, admin) => {
  try {
    const definedTckCodes = await getDefinedTckCodeSet();
    const rows = await all(
      `SELECT c.*,
              SUM(CASE WHEN p.id IS NOT NULL AND COALESCE(p.is_external, 0) = 0 THEN 1 ELSE 0 END) as defendantCount
       FROM cases c
       LEFT JOIN case_people cp ON cp.case_id = c.id
       LEFT JOIN people p ON p.id = cp.person_id ${admin ? "" : "AND " + published}
       GROUP BY c.id
       ORDER BY date DESC, title ASC`
    );
    const mapped = rows.map((row) => ({
      ...row,
      tck_articles: filterKnownTckCodes(parseJsonField(row.tck_articles, []), definedTckCodes),
      timeline_data: parseJsonField(row.timeline_data, { enabled: false, transitionYear: 2016, events: [] }),
      hearing_count: row.hearing_count || 0
    }));
    res.json(mapped);
  } catch (err) {
    res.status(500).json({ error: "Failed to load cases." });
  }
});

editorialRead("cases/:id", async (req, res, admin) => {
  try {
    const definedTckCodes = await getDefinedTckCodeSet();
    const caseRow = await get("SELECT * FROM cases WHERE id = ?", [req.params.id]);
    if (!caseRow) return res.status(404).json({ error: "Case not found." });

    const people = await all(
      `SELECT p.*, cp.relationship
       FROM case_people cp
       JOIN people p ON p.id = cp.person_id
       WHERE cp.case_id = ?
       ${admin ? "" : "AND " + published}
       ORDER BY p.name ASC`,
      [req.params.id]
    );

    const mappedPeople = people.map((person) => ({
      ...person,
      tck_articles: filterKnownTckCodes(parseJsonField(person.tck_articles, []), definedTckCodes),
      accusations: parseJsonField(person.accusations, []).map((acc) => ({
        ...acc,
        tckCodes: filterKnownTckCodes(acc?.tckCodes, definedTckCodes)
      })),
      evidence_items: parseJsonField(person.evidence_items, []),
      defense: parseJsonField(person.defense, []),
      related_profiles: parseJsonField(person.related_profiles, []),
      hierarchy: parseJsonField(person.hierarchy, {}),
      action_numbers: parseJsonField(person.action_numbers, []),
      is_external: !!person.is_external
    }));

    const actions = await all(
      "SELECT * FROM actions WHERE case_id = ? ORDER BY action_num ASC",
      [req.params.id]
    );
    const ids = new Set(people.map(p => p.id));
    const refs = admin ? values => values : visibleReferences(people);
    const mappedActions = actions.filter(a => admin || ids.has(a.person_id)).map((a) => ({
      ...a,
      tck_codes: filterKnownTckCodes(parseJsonField(a.tck_codes, []), definedTckCodes),
      mentioned_names: refs(parseJsonField(a.mentioned_names, []))
    }));

    res.json({
      ...caseRow,
      tck_articles: filterKnownTckCodes(parseJsonField(caseRow.tck_articles, []), definedTckCodes),
      timeline_data: parseJsonField(caseRow.timeline_data, { enabled: false, transitionYear: 2016, events: [] }),
      hearing_count: caseRow.hearing_count || 0,
      people: admin ? mappedPeople : publicPeople(mappedPeople, refs),
      actions: mappedActions
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to load case." });
  }
});

editorialRead("people", async (req, res, admin) => {
  try {
    const definedTckCodes = await getDefinedTckCodeSet();
    const rows = await all("SELECT * FROM people p " + (admin ? "" : "WHERE " + published) + " ORDER BY name ASC");
    const mapped = rows.map((person) => ({
      ...person,
      tck_articles: filterKnownTckCodes(parseJsonField(person.tck_articles, []), definedTckCodes),
      accusations: parseJsonField(person.accusations, []).map((acc) => ({
        ...acc,
        tckCodes: filterKnownTckCodes(acc?.tckCodes, definedTckCodes)
      })),
      evidence_items: parseJsonField(person.evidence_items, []),
      defense: parseJsonField(person.defense, []),
      related_profiles: parseJsonField(person.related_profiles, []),
      hierarchy: parseJsonField(person.hierarchy, {}),
      action_numbers: parseJsonField(person.action_numbers, []),
      is_external: !!person.is_external
    }));
    res.json(admin ? mapped : publicPeople(mapped, visibleReferences(rows)));
  } catch (err) {
    res.status(500).json({ error: "Failed to load people." });
  }
});

app.post("/api/people/find-or-create", requireAuthApi, durable(async (req, res) => {
  try {
    const definedTckCodes = await getDefinedTckCodeSet();
    const { name, role, caseId } = req.body;
    if (!name) return res.status(400).json({ error: "İsim gerekli." });
    const existing = await get("SELECT * FROM people WHERE LOWER(name) = LOWER(?)", [name.trim()]);
    if (existing) {
      if (caseId) {
        await run("INSERT OR REPLACE INTO case_people (case_id, person_id, relationship) VALUES (?, ?, '')", [caseId, existing.id]);
      }
      res.json({
        ...existing,
        tck_articles: filterKnownTckCodes(parseJsonField(existing.tck_articles, []), definedTckCodes),
        action_numbers: parseJsonField(existing.action_numbers, []),
        created: false
      });
    } else {
      const person = await createPerson({ name: name.trim(), role: role || "unknown" });
      if (caseId) {
        await linkPerson(caseId, person.id);
      }
      res.status(201).json({ ...person, created: true });
    }
  } catch (err) {
    res.status(500).json({ error: "Kişi oluşturulamadı." });
  }
}));

app.post("/api/cases", requireAuthApi, durable(async (req, res) => {
  try {
    if (!req.body.title) return res.status(400).json({ error: "Title is required." });
    const record = await createCase(req.body);
    res.status(201).json(record);
  } catch (err) {
    res.status(500).json({ error: "Failed to create case." });
  }
}));

app.put("/api/cases/:id", requireAuthApi, durable(async (req, res) => {
  try {
    const updated = await updateCase(req.params.id, req.body);
    if (!updated) return res.status(404).json({ error: "Case not found." });
    res.json({
      ...updated,
      tck_articles: parseJsonField(updated.tck_articles, []),
      timeline_data: parseJsonField(updated.timeline_data, { enabled: false, transitionYear: 2016, events: [] })
    });
  } catch (err) {
    res.status(500).json({ error: "Dava güncellenemedi." });
  }
}));

async function caseMembers(id) {
  if (!id) return [];
  return all("SELECT p.id,p.name,p.role FROM people p JOIN case_people cp ON cp.person_id=p.id WHERE cp.case_id=?", [id]);
}

async function profileCards(body, owner, defined) {
  const members = await caseMembers(body.sourceCaseId);
  const ownName = body.name?.trim().normalize("NFC").toLocaleLowerCase("tr");
  return (Array.isArray(body.accusations) ? body.accusations : []).map(acc => ({
    ...acc,
    tckCodes: filterKnownTckCodes(acc.tckCodes, defined),
    mentionedNames: body.sourceCaseId ? resolveMentions(acc.mentionedNames, members, owner)
      .filter(m => m.personId || m.name.trim().normalize("NFC").toLocaleLowerCase("tr") !== ownName) : acc.mentionedNames
  }));
}

// Keep unparsed text out of public people and case responses.
async function saveProfileSource(personId, { sourceText, sourceCaseId }) {
  if (typeof sourceText !== "string" || !sourceText.trim()) return;
  await run(`INSERT INTO profile_sources (case_id, person_id, source_text) VALUES (?, ?, ?)
    ON CONFLICT(case_id, person_id) DO UPDATE SET source_text = excluded.source_text`,
    [sourceCaseId || "", personId, sourceText]);
}

app.get("/api/admin/profile-source/:id", requireAuthApi, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const row = await get("SELECT source_text FROM profile_sources WHERE person_id = ? AND case_id = ?",
      [req.params.id, req.query.caseId || ""]);
    res.json({ sourceText: row?.source_text ?? "" });
  } catch {
    res.status(500).json({ error: "Profil metni yüklenemedi." });
  }
});

app.post("/api/people", requireAuthApi, durable(async (req, res) => {
  try {
    if (!req.body.name) return res.status(400).json({ error: "Name is required." });
    const definedTckCodes = await getDefinedTckCodeSet();
    const payload = {
      ...req.body,
      accusations: await profileCards(req.body, null, definedTckCodes),
      tck_articles: filterKnownTckCodes(req.body.tck_articles, definedTckCodes)
    };
    const record = await createPerson(payload);
    await saveProfileSource(record.id, req.body);
    res.status(201).json(record);
  } catch (err) {
    res.status(500).json({ error: "Failed to create person." });
  }
}));

app.put("/api/people/:id", requireAuthApi, durable(async (req, res) => {
  try {
    const existing = await get("SELECT * FROM people WHERE id = ?", [req.params.id]);
    if (!existing) return res.status(404).json({ error: "Person not found." });

    const b = req.body;
    const definedTckCodes = await getDefinedTckCodeSet();
    const sanitizedTckArticles = b.tck_articles !== undefined
      ? filterKnownTckCodes(b.tck_articles, definedTckCodes)
      : parseJsonField(existing.tck_articles, []);
    const sanitizedAccusations = b.accusations !== undefined
      ? await profileCards(b, existing.id, definedTckCodes)
      : parseJsonField(existing.accusations, []);

    await run(
      `UPDATE people SET
        name = ?, role = ?, charge = ?, claim = ?, evidence = ?, photo_url = ?,
        tck_articles = ?, accusations = ?, evidence_items = ?, defense = ?,
        related_profiles = ?, hierarchy = ?, is_external = ?,
        organization = ?, title = ?, sentence_demand = ?, action_numbers = ?, is_draft = ?
       WHERE id = ?`,
      [
        b.name ?? existing.name,
        b.role ?? existing.role,
        b.charge ?? existing.charge,
        b.claim ?? existing.claim,
        b.evidence ?? existing.evidence,
        b.photo_url ?? existing.photo_url,
        JSON.stringify(sanitizedTckArticles),
        JSON.stringify(sanitizedAccusations),
        JSON.stringify(b.evidence_items ?? parseJsonField(existing.evidence_items, [])),
        JSON.stringify(b.defense ?? parseJsonField(existing.defense, [])),
        JSON.stringify(b.related_profiles ?? parseJsonField(existing.related_profiles, [])),
        JSON.stringify(b.hierarchy ?? parseJsonField(existing.hierarchy, {})),
        b.is_external ?? existing.is_external,
        b.organization ?? existing.organization,
        b.title ?? existing.title,
        b.sentence_demand ?? existing.sentence_demand,
        JSON.stringify(b.action_numbers ?? parseJsonField(existing.action_numbers, [])),
        b.is_draft === undefined ? existing.is_draft : Number(!!b.is_draft),
        req.params.id
      ]
    );

    await saveProfileSource(req.params.id, b);
    const updated = await get("SELECT * FROM people WHERE id = ?", [req.params.id]);
    res.json({
      ...updated,
      tck_articles: filterKnownTckCodes(parseJsonField(updated.tck_articles, []), definedTckCodes),
      action_numbers: parseJsonField(updated.action_numbers, []),
      accusations: parseJsonField(updated.accusations, []).map((acc) => ({
        ...acc,
        tckCodes: filterKnownTckCodes(acc?.tckCodes, definedTckCodes)
      })),
      evidence_items: parseJsonField(updated.evidence_items, []),
      defense: parseJsonField(updated.defense, []),
      related_profiles: parseJsonField(updated.related_profiles, []),
      hierarchy: parseJsonField(updated.hierarchy, {})
    });
  } catch (err) {
    res.status(500).json({ error: "Profil güncellenemedi." });
  }
}));

app.post("/api/case-people", requireAuthApi, durable(async (req, res) => {
  try {
    const { caseId, personId, relationship } = req.body;
    if (!caseId || !personId) {
      return res.status(400).json({ error: "caseId and personId are required." });
    }
    await linkPerson(caseId, personId, relationship || "");
    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to link person." });
  }
}));

app.post("/api/actions", requireAuthApi, durable(async (req, res) => {
  try {
    const definedTckCodes = await getDefinedTckCodeSet();
    const payload = {
      ...req.body,
      mentioned_names: resolveMentions(req.body.mentioned_names ?? req.body.mentionedNames,
        await caseMembers(req.body.caseId || req.body.case_id), req.body.personId || req.body.person_id),
      tckCodes: filterKnownTckCodes(req.body.tckCodes, definedTckCodes)
    };
    const record = await createAction(payload);
    res.status(201).json(record);
  } catch (err) {
    res.status(500).json({ error: "Eylem kaydedilemedi." });
  }
}));

app.delete("/api/actions", requireAuthApi, durable(async (req, res) => {
  try {
    const { caseId, personId } = req.query;
    if (caseId && personId) {
      await run("DELETE FROM actions WHERE case_id = ? AND person_id = ?", [caseId, personId]);
    } else if (personId) {
      await run("DELETE FROM actions WHERE person_id = ?", [personId]);
    } else {
      return res.status(400).json({ error: "personId gerekli." });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Eylemler silinemedi." });
  }
}));

app.delete("/api/actions/by-eylem", requireAuthApi, durable(async (req, res) => {
  try {
    const { caseId, actionNum } = req.query;
    if (!caseId || !actionNum) {
      return res.status(400).json({ error: "caseId ve actionNum gerekli." });
    }
    await run("DELETE FROM actions WHERE case_id = ? AND action_num = ?", [caseId, actionNum]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Eylem kayıtları silinemedi." });
  }
}));

editorialRead("actions", async (req, res, admin) => {
  try {
    const definedTckCodes = await getDefinedTckCodeSet();
    const filters = admin ? [] : [publishedOwner];
    const args = [];
    for (const [key, column] of [["caseId", "case_id"], ["personId", "person_id"]]) {
      if (!req.query[key]) continue;
      filters.push(column + " = ?");
      args.push(req.query[key]);
    }
    const where = filters.length ? " WHERE " + filters.join(" AND ") : "";
    const rows = await all("SELECT * FROM actions" + where + " ORDER BY action_num ASC", args);
    const refs = admin ? values => values : visibleReferences(await all("SELECT id, name FROM people p WHERE " + published));
    const mapped = rows.map((r) => ({
      ...r,
      tck_codes: filterKnownTckCodes(parseJsonField(r.tck_codes, []), definedTckCodes),
      mentioned_names: refs(parseJsonField(r.mentioned_names, []))
    }));
    res.json(mapped);
  } catch (err) {
    res.status(500).json({ error: "Eylemler yüklenemedi." });
  }
});

app.get("/api/eylem-summaries", async (req, res) => {
  try {
    const { caseId } = req.query;
    if (!caseId) return res.status(400).json({ error: "caseId gerekli." });
    const rows = await getEylemSummaries(caseId);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: "Eylem özetleri yüklenemedi." });
  }
});

app.post("/api/eylem-summaries", requireAuthApi, durable(async (req, res) => {
  try {
    const { caseId, eylemNum, summary } = req.body;
    if (!caseId || !eylemNum) return res.status(400).json({ error: "caseId ve eylemNum gerekli." });
    const record = await upsertEylemSummary(caseId, eylemNum, summary || "");
    res.status(201).json(record);
  } catch (err) {
    res.status(500).json({ error: "Eylem özeti kaydedilemedi." });
  }
}));

app.post("/api/eylem-summaries/bulk", requireAuthApi, durable(async (req, res) => {
  try {
    const { caseId, summaries } = req.body;
    if (!caseId || !Array.isArray(summaries)) return res.status(400).json({ error: "caseId ve summaries dizisi gerekli." });
    const results = [];
    for (const s of summaries) {
      const record = await upsertEylemSummary(caseId, s.eylemNum, s.summary || "");
      results.push(record);
    }
    res.status(201).json(results);
  } catch (err) {
    res.status(500).json({ error: "Eylem özetleri kaydedilemedi." });
  }
}));

app.delete("/api/eylem/:caseId/:eylemNum", requireAuthApi, durable(async (req, res) => {
  try {
    const { caseId, eylemNum } = req.params;
    if (!caseId || !eylemNum) return res.status(400).json({ error: "caseId ve eylemNum gerekli." });
    await run("DELETE FROM eylem_summaries WHERE case_id = ? AND eylem_num = ?", [caseId, eylemNum]);
    await run("DELETE FROM actions WHERE case_id = ? AND action_num = ?", [caseId, eylemNum]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Eylem silinemedi." });
  }
}));

app.get("/api/graph", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const scope = req.query.scope || "all";
    const caseId = req.query.caseId || "";
    const incident = req.query.incident || "";
    const dossier = req.query.dossier || "";

    const people = await all("SELECT * FROM people p WHERE " + published + " ORDER BY name ASC");
    const casePeople = await all(
      `SELECT cp.person_id, cp.case_id, c.incident, c.dossier
       FROM case_people cp
       JOIN cases c ON c.id = cp.case_id`
    );

    const peopleById = new Map(people.map((p) => [p.id, p]));

    const groups = {
      case: new Map(),
      incident: new Map(),
      dossier: new Map()
    };

    for (const row of casePeople) {
      if (!peopleById.has(row.person_id)) continue;
      if (!groups.case.has(row.case_id)) groups.case.set(row.case_id, new Set());
      groups.case.get(row.case_id).add(row.person_id);

      if (row.incident) {
        if (!groups.incident.has(row.incident)) groups.incident.set(row.incident, new Set());
        groups.incident.get(row.incident).add(row.person_id);
      }

      if (row.dossier) {
        if (!groups.dossier.has(row.dossier)) groups.dossier.set(row.dossier, new Set());
        groups.dossier.get(row.dossier).add(row.person_id);
      }
    }

    const nodes = people.map((p) => ({
      id: p.id,
      label: p.name,
      title: p.role || "",
      group: p.role || "Unassigned",
      image: p.photo_url || ""
    }));

    const edges = [];
    const edgeSet = new Set();

    function addEdge(a, b, label) {
      const key = [a, b, label].sort().join("|");
      if (edgeSet.has(key) || a === b) return;
      edgeSet.add(key);
      edges.push({ from: a, to: b, label });
    }

    function connectGroup(set, label) {
      const ids = Array.from(set);
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          addEdge(ids[i], ids[j], label);
        }
      }
    }

    if (scope === "case" && caseId && groups.case.has(caseId)) {
      connectGroup(groups.case.get(caseId), "Same case");
    } else if (scope === "incident" && incident && groups.incident.has(incident)) {
      connectGroup(groups.incident.get(incident), "Same incident");
    } else if (scope === "dossier" && dossier && groups.dossier.has(dossier)) {
      connectGroup(groups.dossier.get(dossier), "Same dossier");
    } else {
      for (const set of groups.case.values()) connectGroup(set, "Same case");
      for (const set of groups.incident.values()) connectGroup(set, "Same incident");
      for (const set of groups.dossier.values()) connectGroup(set, "Same dossier");
    }

    const filteredNodes =
      edges.length === 0
        ? nodes
        : nodes.filter((node) => {
            return edges.some((edge) => edge.from === node.id || edge.to === node.id);
          });

    res.json({ nodes: filteredNodes, edges });
  } catch (err) {
    res.status(500).json({ error: "Failed to build graph." });
  }
});

app.get("/api/tck-summary", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const definitions = await all("SELECT code FROM tck_definitions ORDER BY code ASC");
    const actions = await all("SELECT * FROM actions WHERE " + publishedOwner + " ORDER BY action_num ASC");
    const people = await all("SELECT * FROM people p WHERE " + published + " ORDER BY name ASC");
    const casePeople = await all("SELECT * FROM case_people");
    const cases = await all("SELECT id, title FROM cases");

    const caseMap = new Map(cases.map(c => [c.id, c.title]));
    const personMap = new Map(people.map(p => [p.id, p]));

    const personCases = new Map();
    for (const cp of casePeople) {
      if (!personCases.has(cp.person_id)) personCases.set(cp.person_id, new Set());
      personCases.get(cp.person_id).add(cp.case_id);
    }

    const tckData = new Map();
    for (const row of definitions) {
      const code = normalizeTckCode(row.code);
      if (!code) continue;
      tckData.set(code, { article: code, profiles: [] });
    }

    for (const action of actions) {
      const codes = parseJsonField(action.tck_codes, []);
      for (const code of codes) {
        const normalized = normalizeTckCode(code);
        if (!normalized) continue;
        const root = rootTckCode(normalized);
        if (!tckData.has(normalized)) {
          if (!tckData.has(root)) continue;
          tckData.set(normalized, { article: normalized, profiles: [] });
        }
        const person = personMap.get(action.person_id);
        if (!person) continue;

        const caseIds = personCases.get(action.person_id);
        const actionCaseTitle = caseMap.get(action.case_id) || (caseIds ? caseMap.get([...caseIds][0]) || "" : "");
        const actionCaseId = action.case_id || (caseIds ? [...caseIds][0] || "" : "");

        tckData.get(normalized).profiles.push({
          personId: person.id,
          name: person.name,
          role: person.role,
          organization: person.organization,
          actionNum: action.action_num,
          actionTitle: action.title,
          claim: action.claim,
          evidence: action.evidence,
          defense: action.defense,
          sentenceDemand: action.sentence_demand || person.sentence_demand,
          caseId: actionCaseId,
          caseTitle: actionCaseTitle
        });
      }
    }

    for (const person of people) {
      const articles = parseJsonField(person.tck_articles, []);
      for (const code of articles) {
        const normalized = normalizeTckCode(code);
        if (!normalized) continue;
        const root = rootTckCode(normalized);
        if (!tckData.has(normalized)) {
          if (!tckData.has(root)) continue;
          tckData.set(normalized, { article: normalized, profiles: [] });
        }
        const existing = tckData.get(normalized).profiles;
        if (existing.some(p => p.personId === person.id)) continue;

        const caseIds = personCases.get(person.id);
        const caseTitle = caseIds ? caseMap.get([...caseIds][0]) || "" : "";
        const caseId = caseIds ? [...caseIds][0] || "" : "";

        existing.push({
          personId: person.id,
          name: person.name,
          role: person.role,
          organization: person.organization,
          actionNum: null,
          actionTitle: null,
          claim: person.charge,
          evidence: person.evidence,
          defense: null,
          sentenceDemand: person.sentence_demand,
          caseId,
          caseTitle
        });
      }
    }

    const result = Array.from(tckData.values()).sort((a, b) => {
      const na = parseInt(a.article) || 0;
      const nb = parseInt(b.article) || 0;
      return na - nb || a.article.localeCompare(b.article);
    });

    res.json(result);
  } catch (err) {
    console.error("TCK summary error:", err);
    res.status(500).json({ error: "TCK verileri yüklenemedi." });
  }
});

app.get("/api/tck-definitions", async (req, res) => {
  try {
    const rows = await all("SELECT code, short_desc, full_text, source_url, category, status FROM tck_definitions ORDER BY code ASC");
    res.json(rows);
  } catch (err) {
    console.error("TCK definitions error:", err);
    res.status(500).json({ error: "TCK tanımları yüklenemedi." });
  }
});

app.get("/api/tck-article-parts", async (req, res) => {
  try {
    const tckCode = normalizeTckCode(req.query.tck || req.query.tckCode || "");
    const root = rootTckCode(tckCode);
    const params = [];
    let where = "";
    if (tckCode) {
      where = "WHERE article_code = ? OR code = ? OR parent_code = ?";
      params.push(root || tckCode, tckCode, tckCode);
    }
    const rows = await all(
      `SELECT code, article_code, parent_code, level, label, title, text, category, status, source_url, book, part, chapter, order_index
       FROM tck_article_parts
       ${where}
       ORDER BY order_index ASC, code ASC`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error("TCK article parts error:", err);
    res.status(500).json({ error: "TCK kırılımları yüklenemedi." });
  }
});

app.put("/api/tck-definitions/:code", requireAuthApi, async (req, res) => {
  try {
    const { code } = req.params;
    const { short_desc, full_text, source_url } = req.body || {};
    const existing = await get("SELECT code, short_desc, full_text, source_url FROM tck_definitions WHERE code = ?", [code]);
    if (existing) {
      await run(
        "UPDATE tck_definitions SET short_desc = ?, full_text = ?, source_url = ? WHERE code = ?",
        [
          short_desc !== undefined ? short_desc : (existing.short_desc || ""),
          full_text !== undefined ? full_text : (existing.full_text || ""),
          source_url !== undefined ? source_url : (existing.source_url || ""),
          code
        ]
      );
    } else {
      await run(
        "INSERT INTO tck_definitions (code, short_desc, full_text, source_url) VALUES (?, ?, ?, ?)",
        [code, short_desc || "", full_text || "", source_url || ""]
      );
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("TCK definition update error:", err);
    res.status(500).json({ error: "TCK tanımı güncellenemedi." });
  }
});

app.post("/api/tck-definitions", requireAuthApi, async (req, res) => {
  try {
    const { code, short_desc, full_text, source_url } = req.body || {};
    if (!code) return res.status(400).json({ error: "Madde kodu gerekli." });
    const existing = await get("SELECT code FROM tck_definitions WHERE code = ?", [code]);
    if (existing) {
      return res.status(409).json({ error: "Bu madde zaten mevcut." });
    }
    await run(
      "INSERT INTO tck_definitions (code, short_desc, full_text, source_url) VALUES (?, ?, ?, ?)",
      [code, short_desc || "", full_text || "", source_url || ""]
    );
    res.json({ ok: true, code });
  } catch (err) {
    console.error("TCK definition create error:", err);
    res.status(500).json({ error: "TCK tanımı oluşturulamadı." });
  }
});

app.delete("/api/tck-definitions/:code", requireAuthApi, async (req, res) => {
  try {
    await run("DELETE FROM tck_definitions WHERE code = ?", [req.params.code]);
    res.json({ ok: true });
  } catch (err) {
    console.error("TCK definition delete error:", err);
    res.status(500).json({ error: "TCK tanımı silinemedi." });
  }
});

app.get("/api/legal-index/problem-hf-ids", requireAuthApi, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10000, 1), 50000);
    const flag = String(req.query.flag || "").trim();
    const order = String(req.query.order || "oldest").trim() === "newest" ? "newest" : "oldest";
    const result = await fetchSupabaseProblemHfIds({ limit, flag, order });
    res.json({
      ok: true,
      distinct_hf_ids: result.hf_ids.length,
      citation_rows_scanned: result.citation_rows_scanned,
      flag_counts: result.flag_counts,
      hf_ids: result.hf_ids
    });
  } catch (err) {
    console.error("Problem HF ID lookup error:", err);
    res.status(500).json({ error: err.message || "Problemli HF kayıtları alınamadı." });
  }
});

app.get("/api/legal-index/problem-citations", requireAuthApi, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 5000);
    const flag = String(req.query.flag || "").trim();
    const hfId = String(req.query.hf_id || req.query.hfId || "").trim();
    const order = String(req.query.order || "oldest").trim() === "newest" ? "newest" : "oldest";
    const rows = await fetchSupabaseProblemCitations({ limit, flag, order, hfId });
    res.json({
      ok: true,
      rows_returned: rows.length,
      rows
    });
  } catch (err) {
    console.error("Problem citation lookup error:", err);
    res.status(500).json({ error: err.message || "Problemli citation kayıtları alınamadı." });
  }
});

app.get("/api/legal-index/zero-citation-decisions", requireAuthApi, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5000, 1), 50000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const scanLimit = Math.min(Math.max(parseInt(req.query.scan_limit || req.query.scanLimit, 10) || Math.max(limit * 10, 1000), 1), 500000);
    const order = String(req.query.order || "oldest").trim() === "newest" ? "newest" : "oldest";
    const result = await fetchSupabaseZeroCitationDecisions({ limit, offset, scanLimit, order });
    res.json({
      ok: true,
      rows_returned: result.rows.length,
      distinct_hf_ids: result.hf_ids.length,
      decisions_scanned: result.decisions_scanned,
      start_offset: result.start_offset,
      next_offset: result.next_offset,
      hf_ids: result.hf_ids,
      rows: result.rows
    });
  } catch (err) {
    console.error("Zero-citation decision lookup error:", err);
    res.status(500).json({ error: err.message || "Atıfsız karar kayıtları alınamadı." });
  }
});

app.get("/api/legal-index/local-status", requireAuthApi, async (req, res) => {
  try {
    res.json({ ok: true, ...(await getLocalLegalIndexStatus()) });
  } catch (err) {
    console.error("Local legal index status error:", err);
    res.status(500).json({ error: err.message || "Lokal hukuk indeksi durumu alınamadı." });
  }
});

app.post("/api/legal-index/audit-rows", requireAuthApi, async (req, res) => {
  try {
    if (!isSupabaseWriteEnabled()) {
      return res.status(400).json({
        error: "Supabase yazma anahtarı yok. Render Environment bölümüne SUPABASE_URL ve SUPABASE_SERVICE_ROLE_KEY eklenmeli."
      });
    }
    const compact = req.body?.compact !== false;
    const insertRuleOnly = Boolean(req.body?.insertRuleOnly || req.body?.insert_rule_only);
    const rows = (Array.isArray(req.body?.rows) ? req.body.rows : [])
      .map((item, index) => {
        if (item?.row) return item;
        return { row_idx: item?.row_idx ?? index, row: item || {} };
      })
      .filter((item) => item?.row && (item.row.id || item.row.text || item.row.mevzuat_atif));
    if (!rows.length) {
      return res.status(400).json({ error: "Audit için rows dizisi boş." });
    }

    const rowsToStore = [];
    const auditStats = {
      hf_refs: 0,
      rule_refs: 0,
      exact_matches: 0,
      granularity_mismatches: 0,
      same_article_conflicts: 0,
      hf_only: 0,
      rule_only: 0,
      needs_review: 0,
      conflicts: 0
    };

    rows.forEach((rowWrapper) => {
      const auditResult = buildAuditedLegalReferencesForRow(rowWrapper, {
        compact,
        withContext: !compact,
        insertRuleOnly
      });
      Object.keys(auditStats).forEach((key) => {
        auditStats[key] += Number(auditResult.stats?.[key] || 0);
      });
      rowsToStore.push({ rowWrapper, citations: auditResult.citations });
    });

    const rowsWithCitations = rowsToStore.filter((item) => item.citations.length).length;
    const stored = await upsertSupabaseDecisionCitationBatch(rowsToStore, "problem-audit", { compact, auditRules: true });

    res.json({
      ok: true,
      rows_received: rows.length,
      rows_indexed: rowsToStore.length,
      rows_with_citations: rowsWithCitations,
      decisions_indexed: stored.decisions_indexed,
      citations_indexed: stored.citations_indexed,
      insert_rule_only: insertRuleOnly,
      audit_stats: auditStats
    });
  } catch (err) {
    console.error("Direct legal row audit error:", err);
    res.status(500).json({ error: err.message || "Satır bazlı mevzuat audit yapılamadı." });
  }
});

app.post("/api/legal-index/scan-batch", requireAuthApi, async (req, res) => {
  try {
    const dryRun = Boolean(req.body?.dryRun || req.body?.dry_run);
    if (!dryRun && !isSupabaseWriteEnabled()) {
      return res.status(400).json({
        error: "Supabase yazma anahtarı yok. Render Environment bölümüne SUPABASE_URL ve SUPABASE_SERVICE_ROLE_KEY eklenmeli."
      });
    }
    const config = String(req.body?.config || "yargitay").trim();
    const offset = Math.max(0, parseInt(req.body?.offset, 10) || 0);
    const length = Math.min(Math.max(parseInt(req.body?.length, 10) || 100, 1), 100);
    const query = String(req.body?.query || req.body?.legalRef || "").trim();
    const compact = Boolean(req.body?.compact || req.body?.compactIndex);
    const tagsOnly = typeof req.body?.tagsOnly === "boolean" ? req.body.tagsOnly : compact;
    const ruleAudit = Boolean(req.body?.ruleAudit || req.body?.auditRules);
    const insertRuleOnly = Boolean(req.body?.insertRuleOnly || req.body?.insert_rule_only);
    const onlyHfIds = (Array.isArray(req.body?.onlyHfIds) ? req.body.onlyHfIds : [])
      .map((item) => String(item || "").trim())
      .filter(Boolean)
      .slice(0, 20000);
    const targetRef = parseLegalReferenceInput(req.body?.legalRef || query || "", { defaultLawCode: "TCK" });
    if (dryRun) {
      const result = await scanHfRowsBatch({ config, offset, length, targetRef, query, dryRun: true, compact, tagsOnly, ruleAudit, insertRuleOnly, onlyHfIds });
      return res.json({ id: "dry-run", ...result });
    }
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    await run(
      `INSERT INTO deep_search_jobs
        (id, query, tck_code, law_no, law_code, article, paragraph, subparagraph, canonical_ref, query_plan, status, progress_percent, estimated_seconds, status_message, matched_count, started_at, finished_at, error, retry_count, last_attempt_at, next_attempt_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        runId,
        query || (targetRef ? labelLegalRef(targetRef) : `HF rows ${config}`),
        targetRef?.law_no === "5237" && targetRef?.law_code === "TCK" ? formatArticlePath(targetRef) : "",
        targetRef?.law_no || "",
        targetRef?.law_code || "",
        targetRef?.article || "",
        targetRef?.paragraph || "",
        targetRef?.subparagraph || "",
        canonicalLegalRef(targetRef),
        JSON.stringify(targetRef ? buildDeepSearchQueries(query || labelLegalRef(targetRef), targetRef, "") : []),
        "running",
        5,
        60,
        `${config} kaynağında ${offset}-${offset + length} arası satırlar mevzuat atfı için ${ruleAudit ? "rule audit ile " : ""}taranıyor.${onlyHfIds.length ? ` Hedef problemli karar sayısı: ${onlyHfIds.length}.` : ""}`,
        0,
        startedAt,
        "",
        "",
        0,
        startedAt,
        ""
      ]
    );
    const result = await scanHfRowsBatch({ config, offset, length, targetRef, query, compact, tagsOnly, ruleAudit, insertRuleOnly, onlyHfIds });
    await run(
      "UPDATE deep_search_jobs SET status = ?, progress_percent = ?, estimated_seconds = ?, matched_count = ?, status_message = ?, finished_at = ? WHERE id = ?",
      [
        "completed",
        100,
        0,
        result.decisions_indexed,
        `${result.rows_scanned} karar satırı tarandı; ${result.decisions_indexed} karar ve ${result.citations_indexed} mevzuat atfı Supabase indeksine yazıldı.`,
        new Date().toISOString(),
        runId
      ]
    );
    res.json({ id: runId, ...result });
  } catch (err) {
    console.error("Legal index batch error:", err);
    res.status(500).json({ error: err.message || "Mevzuat indeksi batch taraması yapılamadı." });
  }
});

app.get("/api/legal-references", async (req, res) => {
  try {
    const tckCode = normalizeTckCode(req.query.tck || req.query.tckCode || "");
    const legalRef = legalRefFromBody(req.query)
      || parseLegalReferenceInput(req.query.legalRef || req.query.reference || "", { defaultLawCode: tckCode ? "TCK" : "" })
      || (tckCode ? parseLegalReferenceInput(`TCK ${tckCode}`, { defaultLawCode: "TCK" }) : null);
    const query = String(req.query.q || "").trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 6, 1), 250);
    if (process.env.LEGAL_SEARCH_BACKEND === "supabase-v2") {
      // The unfiltered legacy preview is not a representative corpus search.
      if (!legalRef && !query) return res.json([]);
      try {
        const search = createLegalSearchV2({
          url: SUPABASE_URL, key: SUPABASE_WRITE_KEY,
          parseReference: parseLegalReferenceInput, canonicalReference: canonicalLegalRef,
        });
        const payload = await search.search({
          legalRef: legalRef ? `${legalRef.law_no}/${formatArticlePath(legalRef)}` : "",
          query, limit: Math.min(limit, 100),
        });
        return res.json(payload.results);
      } catch (error) {
        return res.status(error.status || 503).json({ error: error.message });
      }
    }
    const params = [];
    const where = [];
    let supabaseRows = [];
    let localIndexRows = [];

    try {
      localIndexRows = await fetchLocalLegalReferences({ legalRef, query, limit });
    } catch (err) {
      console.warn("Local legal index lookup skipped:", err.message);
    }

    if ((!localIndexRows.length || LOCAL_LEGAL_INDEX_SUPABASE_FALLBACK) && localIndexRows.length < limit) {
      try {
        supabaseRows = await fetchSupabaseLegalReferences({ legalRef, query, limit: limit - localIndexRows.length });
      } catch (err) {
        console.warn("Supabase legal reference lookup skipped:", err.message);
      }
    }

    if (legalRef) {
      const needles = [
        canonicalLegalRef(legalRef),
        labelLegalRef(legalRef),
        `${legalRef.law_no}:${legalRef.law_code}:${legalRef.article}`,
        `${legalRef.law_code} ${legalRef.article}`,
        legalRef.law_no === "5237" && legalRef.law_code === "TCK" ? formatArticlePath(legalRef) : ""
      ].filter(Boolean);
      where.push(`(${needles.map(() => "detected_law_refs LIKE ?").join(" OR ")}${tckCode ? " OR detected_tck_codes LIKE ?" : ""})`);
      params.push(...needles.map(likeNeedle));
      if (tckCode) params.push(likeNeedle(tckCode));
    }

    if (query) {
      where.push("(court LIKE ? OR esas_no LIKE ? OR karar_no LIKE ? OR short_preview LIKE ? OR detected_law_refs LIKE ?)");
      const q = likeNeedle(query);
      params.push(q, q, q, q, q);
    }

    const sql = `
      SELECT *
      FROM legal_references
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY karar_tarihi DESC, year DESC
      LIMIT ?
    `;
    const rows = await all(sql, [...params, limit]);
    res.json(mergeLegalReferences([...localIndexRows, ...supabaseRows], rows.map(mapLegalReference), limit));
  } catch (err) {
    console.error("Legal references error:", err);
    res.status(500).json({ error: "İçtihat kayıtları yüklenemedi." });
  }
});

app.get("/api/legal-index/search-options", async (req, res) => {
  if (process.env.LEGAL_SEARCH_BACKEND === "supabase-v2") {
    try {
      const search = createLegalSearchV2({ url: SUPABASE_URL, key: SUPABASE_WRITE_KEY });
      return res.json(searchRelease.options(await search.options()));
    } catch (error) {
      return res.status(error.status || 503).json({ error: error.message });
    }
  }
  try {
    if (!isLocalLegalIndexEnabled()) return res.json({ ready: false, courts: [], min_date: "", max_date: "", text_search_ready: false });
    const indexState = await localLegalIndexGet("SELECT value FROM legal_index_meta WHERE key='status'");
    if (indexState?.value !== 'ready') return res.json({ ready: false, courts: [], min_date: "", max_date: "", text_search_ready: false });
    const [courtCountsTable, previewFts, dateMeta, fulltextStatus] = await Promise.all([
      localLegalIndexGet(
        `SELECT 1 AS ready
         FROM sqlite_master
         WHERE type = 'table' AND name = 'legal_index_court_counts'`
      ),
      localLegalIndexGet(
        `SELECT 1 AS ready
         FROM sqlite_master
         WHERE type = 'table' AND name = 'legal_index_decisions_fts'`
      ),
      localLegalIndexAll("SELECT key, value FROM legal_index_meta WHERE key IN ('min_date', 'max_date', 'status')"),
      getLocalLegalFulltextStatus()
    ]);
    const courts = courtCountsTable?.ready
      ? await localLegalIndexAll("SELECT court, decision_count AS count FROM legal_index_court_counts ORDER BY court")
      : await localLegalIndexAll(
        `SELECT court, count(*) AS count
         FROM legal_index_decisions
         WHERE court <> ''
         GROUP BY court
         ORDER BY court`
      );
    const storedDates = Object.fromEntries(dateMeta.map((row) => [row.key, row.value]));
    const dates = storedDates.min_date && storedDates.max_date
      ? storedDates
      : await localLegalIndexGet(
        `SELECT min(karar_tarihi) AS min_date, max(karar_tarihi) AS max_date
         FROM legal_index_decisions
         WHERE karar_tarihi <> ''`
      );
    res.json(searchRelease.options({
      ready: storedDates.status === "ready",
      courts: courts.map((row) => ({ court: row.court, count: Number(row.count || 0) })),
      min_date: dates?.min_date || "",
      max_date: dates?.max_date || "",
      text_search_ready: Boolean(fulltextStatus.ready || previewFts?.ready),
      text_search_scope: fulltextStatus.ready ? "fulltext" : previewFts?.ready ? "preview" : "none",
      text_search_rows: fulltextStatus.ready ? Number(fulltextStatus.rows || 0) : 0
    }));
  } catch (err) {
    console.error("Local legal index options error:", err);
    res.status(500).json({ error: "Yerel indeks seçenekleri yüklenemedi." });
  }
});

app.get("/api/legal-index/search", async (req, res) => {
  const searchController = new AbortController();
  const cancelSearch = () => searchController.abort();
  res.once("close", cancelSearch);
  try {
    if (process.env.LEGAL_SEARCH_BACKEND === "supabase-v2") {
      const search = createLegalSearchV2({
        url: SUPABASE_URL, key: SUPABASE_WRITE_KEY,
        parseReference: parseLegalReferenceInput, canonicalReference: canonicalLegalRef,
      });
      try {
        const results = await search.search(req.query, searchController.signal);
        return res.json({ ...results, decision_text_available: decisionTextAvailable });
      } catch (error) {
        if (searchController.signal.aborted) return;
        return res.status(error.status || 503).json({ error: error.message });
      }
    }
    if (!isLocalLegalIndexEnabled()) return res.status(503).json({ error: "Yerel indeks hazır değil." });
    const indexState = await localLegalIndexGet("SELECT value FROM legal_index_meta WHERE key='status'");
    if (indexState?.value !== 'ready') return res.status(503).json({ error: "Yerel indeks güncelleniyor; arama henüz hazır değil." });
    const legalRefInput = String(req.query.legalRef || "").trim();
    const query = String(req.query.query || "").trim();
    const court = String(req.query.court || "").trim();
    const dateFrom = String(req.query.dateFrom || "").trim();
    const dateTo = String(req.query.dateTo || "").trim();
    const caseNo = String(req.query.caseNo || "").trim();
    const decisionNo = String(req.query.decisionNo || "").trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const citationState = ["zero", "tagged"].includes(String(req.query.citationState || ""))
      ? String(req.query.citationState)
      : "";
    const ftsQuery = buildLocalPreviewFtsQuery(query);
    const legalRef = legalRefInput
      ? parseLegalReferenceInput(legalRefInput, { defaultLawCode: "TCK" })
      : null;
    const canonical = canonicalLegalRef(legalRef);

    if (!legalRefInput && !query && !court && !dateFrom && !dateTo && !citationState && !caseNo && !decisionNo) {
      return res.status(400).json({ error: "En az bir arama filtresi gerekli." });
    }
    if (query && !ftsQuery) {
      return res.status(400).json({ error: "Metin sorgusu en az iki karakterli bir kelime içermeli." });
    }
    if (legalRefInput && !canonical) {
      return res.status(400).json({ error: "Mevzuat atfı anlaşılamadı." });
    }
    if ((dateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) || (dateTo && !/^\d{4}-\d{2}-\d{2}$/.test(dateTo))) {
      return res.status(400).json({ error: "Tarih YYYY-AA-GG biçiminde olmalı." });
    }
    if (dateFrom && dateTo && dateFrom > dateTo) {
      return res.status(400).json({ error: "Başlangıç tarihi bitiş tarihinden sonra olamaz." });
    }
    if (caseNo.length > 100 || decisionNo.length > 100) {
      return res.status(400).json({ error: "Esas veya karar numarası çok uzun." });
    }

    const where = [];
    const params = [];
    if (caseNo) { where.push("d.esas_no = ?"); params.push(caseNo); }
    if (decisionNo) { where.push("d.karar_no = ?"); params.push(decisionNo); }
    let textSearchReady = false;
    let textSearchScope = "";
    let fulltextStatus = null;
    if (ftsQuery) {
      fulltextStatus = await getLocalLegalFulltextStatus();
      if (fulltextStatus.ready) {
        textSearchReady = true;
        textSearchScope = "fulltext";
      } else {
        const previewFts = await localLegalIndexGet(
          `SELECT 1 AS ready
           FROM sqlite_master
           WHERE type = 'table' AND name = 'legal_index_decisions_fts'`
        );
        textSearchReady = Boolean(previewFts?.ready);
        textSearchScope = textSearchReady ? "preview" : "";
      }
      if (!textSearchReady) {
        return res.status(503).json({ error: "Karar konusu metin indeksi henüz hazırlanmadı." });
      }
    }
    if (canonical) {
      const label = labelLegalRef(legalRef);
      const compact = legalRef?.law_no && legalRef?.article ? `${legalRef.law_no}/${formatArticlePath(legalRef)}` : "";
      where.push(`EXISTS (
        SELECT 1 FROM legal_index_citations c
        WHERE c.hf_id = d.hf_id
          AND (c.canonical_ref = ? OR c.canonical_ref LIKE ? OR c.raw_reference LIKE ?${compact ? " OR c.raw_reference LIKE ?" : ""})
      )`);
      params.push(canonical, `${canonical}:%`, likeNeedle(label));
      if (compact) params.push(likeNeedle(compact));
    }
    if (court) {
      where.push("d.court = ?");
      params.push(court);
    }
    if (dateFrom) {
      where.push("d.karar_tarihi >= ?");
      params.push(dateFrom);
    }
    if (dateTo) {
      where.push("d.karar_tarihi <= ?");
      params.push(dateTo);
    }
    if (citationState === "zero") where.push("d.citation_count = 0");
    if (citationState === "tagged") where.push("d.citation_count > 0");

    let rows;
    if (textSearchScope === "fulltext") {
      const useFilteredCandidates = where.length > 0 && Boolean(
        (court && (dateFrom || dateTo))
        || (dateFrom && dateTo && dateFrom === dateTo)
      );
      if (useFilteredCandidates) {
        rows = await localLegalTextReader.all(
          `WITH candidates AS MATERIALIZED (
             SELECT d.*, fulltext_map.rowid AS fulltext_rowid
             FROM legal_index_decisions d
             JOIN legal_fulltext.legal_index_fulltext_map fulltext_map ON fulltext_map.hf_id = d.hf_id
             WHERE ${where.join(" AND ")}
           )
           SELECT candidates.*, fulltext_fts.rank AS text_rank
           FROM legal_fulltext.legal_index_fulltext_fts fulltext_fts
           JOIN candidates ON candidates.fulltext_rowid = fulltext_fts.rowid
           WHERE legal_index_fulltext_fts MATCH ?
           ORDER BY text_rank
           LIMIT ? OFFSET ?`,
          [...params, ftsQuery, limit + 1, offset],
          { signal: searchController.signal }
        );
      } else {
        rows = await localLegalTextReader.all(
          `SELECT d.*, fulltext_map.rowid AS fulltext_rowid, fulltext_fts.rank AS text_rank
           FROM legal_fulltext.legal_index_fulltext_fts fulltext_fts
           JOIN legal_fulltext.legal_index_fulltext_map fulltext_map ON fulltext_map.rowid = fulltext_fts.rowid
           JOIN legal_index_decisions d ON d.hf_id = fulltext_map.hf_id
           WHERE legal_index_fulltext_fts MATCH ?${where.length ? ` AND ${where.join(" AND ")}` : ""}
           ORDER BY text_rank
           LIMIT ? OFFSET ?`,
          [ftsQuery, ...params, limit + 1, offset],
          { signal: searchController.signal }
        );
      }
    } else {
      const previewSearch = textSearchScope === "preview";
      const fallbackWhere = previewSearch
        ? ["legal_index_decisions_fts MATCH ?", ...where]
        : where;
      const fallbackParams = previewSearch ? [ftsQuery, ...params] : params;
      rows = await localLegalIndexAll(
        `SELECT d.*${previewSearch ? ", legal_index_decisions_fts.rank AS text_rank" : ""}
         FROM legal_index_decisions d
         ${previewSearch ? "JOIN legal_index_decisions_fts ON legal_index_decisions_fts.rowid = d.rowid" : ""}
         WHERE ${fallbackWhere.join(" AND ")}
         ORDER BY ${previewSearch ? "text_rank ASC" : "d.karar_tarihi DESC, d.hf_id DESC"}
         LIMIT ? OFFSET ?`,
        [...fallbackParams, limit + 1, offset]
      );
    }
    const hasMore = rows.length > limit;
    if (searchController.signal.aborted) return;
    const pageRows = rows.slice(0, limit);
    const hydratedRows = textSearchScope === "fulltext"
      ? await attachFulltextMatchPreviews(pageRows, query, fulltextStatus)
      : pageRows;
    const matchedRefs = legalRef ? [canonical, labelLegalRef(legalRef)].filter(Boolean) : [];
    const results = hydratedRows.map((row) => ({
      id: `local-decision:${row.hf_id}`,
      hf_id: row.hf_id,
      source: row.source || "",
      document_id: row.document_id || "",
      court: row.court || "",
      esas_no: row.esas_no || "",
      karar_no: row.karar_no || "",
      karar_tarihi: row.karar_tarihi || "",
      year: Number(row.year || 0),
      month: Number(row.month || 0),
      short_preview: row.short_preview || "",
      match_preview: row.match_preview || "",
      detected_law_refs: matchedRefs,
      citation_count: Number(row.citation_count || 0),
      indexed_level: "local_legal_index"
    }));
    res.json({ results, has_more: hasMore, offset, limit, text_search: textSearchReady, text_search_scope: textSearchScope || "none" });
  } catch (err) {
    if (searchController.signal.aborted || res.destroyed) return;
    if (err.code === "SEARCH_BUSY") {
      res.set("Retry-After", "5");
      return res.status(503).json({ error: "Metin araması yoğun. Birkaç saniye sonra tekrar deneyin." });
    }
    if (err.code === "SEARCH_TIMEOUT") {
      return res.status(504).json({ error: "Metin araması zaman sınırını aştı. Tarih veya mahkeme filtresiyle aramayı daraltın." });
    }
    console.error("Local legal index search error:", err);
    res.status(500).json({ error: "Yerel karar indeksi aranamadı." });
  } finally {
    res.removeListener("close", cancelSearch);
  }
});

app.post("/api/deep-search-jobs", async (req, res) => {
  try {
    const query = String(req.body?.query || "").trim();
    const tckCodeInput = normalizeTckCode(req.body?.tckCode || "");
    const legalRef = legalRefFromBody(req.body)
      || parseLegalReferenceInput(req.body?.legalRef || req.body?.reference || query, { defaultLawCode: tckCodeInput ? "TCK" : "" })
      || (tckCodeInput ? parseLegalReferenceInput(`TCK ${tckCodeInput}`, { defaultLawCode: "TCK" }) : null);
    const tckCode = legalRef?.law_no === "5237" && legalRef?.law_code === "TCK"
      ? formatArticlePath(legalRef)
      : tckCodeInput;
    const jobQuery = query || (legalRef ? labelLegalRef(legalRef) : (tckCode ? `TCK ${tckCode}` : ""));
    if (!jobQuery && !legalRef) {
      return res.status(400).json({ error: "Arama sorgusu veya mevzuat atfı gerekli." });
    }
    const id = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const tckTitle = tckCode ? await getTckTitleForSearch(tckCode) : "";
    const queryPlan = buildDeepSearchQueries(jobQuery, legalRef, tckTitle);
    const statusMessage = legalRef
      ? "Kuyruğa alındı. Dış indeks hazırsa kesin mevzuat atfı, alias ve yapısal varyasyonlar aranacak."
      : "Kuyruğa alındı. Dış indeks hazırsa serbest metin sorgusu Hugging Face arşivinde aranacak.";
    const estimatedSeconds = 180;
    await run(
      `INSERT INTO deep_search_jobs
        (id, query, tck_code, law_no, law_code, article, paragraph, subparagraph, canonical_ref, query_plan, status, progress_percent, estimated_seconds, status_message, matched_count, started_at, finished_at, error, retry_count, last_attempt_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        jobQuery,
        tckCode,
        legalRef?.law_no || "",
        legalRef?.law_code || "",
        legalRef?.article || "",
        legalRef?.paragraph || "",
        legalRef?.subparagraph || "",
        canonicalLegalRef(legalRef),
        JSON.stringify(queryPlan),
        "queued",
        0,
        estimatedSeconds,
        statusMessage,
        0,
        startedAt,
        "",
        "",
        0,
        ""
      ]
    );
    res.status(202).json({
      id,
      query: jobQuery,
      tck_code: tckCode,
      law_no: legalRef?.law_no || "",
      law_code: legalRef?.law_code || "",
      article: legalRef?.article || "",
      paragraph: legalRef?.paragraph || "",
      subparagraph: legalRef?.subparagraph || "",
      canonical_ref: canonicalLegalRef(legalRef),
      query_plan: queryPlan,
      status: "queued",
      progress_percent: 0,
      estimated_seconds: estimatedSeconds,
      status_message: statusMessage,
      matched_count: 0,
      retry_count: 0,
      started_at: startedAt
    });
  } catch (err) {
    console.error("Deep search job error:", err);
    res.status(500).json({ error: "Derin arama isteği oluşturulamadı." });
  }
});

app.get("/api/deep-search-jobs", requireAuthApi, async (req, res) => {
  try {
    const rows = await all(
      "SELECT * FROM deep_search_jobs ORDER BY started_at DESC LIMIT 50"
    );
    res.json(rows.map(mapDeepSearchJob));
  } catch (err) {
    console.error("Deep search jobs list error:", err);
    res.status(500).json({ error: "Derin arama işleri yüklenemedi." });
  }
});

app.get("/api/deep-search-jobs/:id", async (req, res) => {
  try {
    const row = await get("SELECT * FROM deep_search_jobs WHERE id = ?", [req.params.id]);
    if (!row) return res.status(404).json({ error: "Derin arama işi bulunamadı." });
    res.json(mapDeepSearchJob(row));
  } catch (err) {
    console.error("Deep search job detail error:", err);
    res.status(500).json({ error: "Derin arama durumu yüklenemedi." });
  }
});

// ── Officials ──

app.get("/api/officials", async (req, res) => {
  try {
    let rows;
    if (req.query.role) {
      rows = await all("SELECT * FROM officials WHERE role = ? ORDER BY name ASC", [req.query.role]);
    } else {
      rows = await all("SELECT * FROM officials ORDER BY name ASC");
    }
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: "Görevliler yüklenemedi." });
  }
});

app.get("/api/officials/:id", async (req, res) => {
  try {
    const official = await get("SELECT * FROM officials WHERE id = ?", [req.params.id]);
    if (!official) return res.status(404).json({ error: "Görevli bulunamadı." });
    const caseLinks = await all(
      `SELECT co.role_in_case, c.id, c.title, c.case_number, c.status
       FROM case_officials co
       JOIN cases c ON c.id = co.case_id
       WHERE co.official_id = ?
       ORDER BY c.title ASC`,
      [req.params.id]
    );
    official.cases = caseLinks;
    res.json(official);
  } catch (err) {
    res.status(500).json({ error: "Görevli yüklenemedi." });
  }
});

app.post("/api/officials", requireAuthApi, durable(async (req, res) => {
  try {
    if (!req.body.name) return res.status(400).json({ error: "İsim gerekli." });
    const record = await createOfficial(req.body);
    res.status(201).json(record);
  } catch (err) {
    res.status(500).json({ error: "Görevli kaydedilemedi." });
  }
}));

app.post("/api/case-officials", requireAuthApi, durable(async (req, res) => {
  try {
    const { caseId, officialId, roleInCase } = req.body;
    if (!caseId || !officialId) return res.status(400).json({ error: "caseId ve officialId gerekli." });
    await linkOfficial(caseId, officialId, roleInCase || "");
    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Görevli bağlanamadı." });
  }
}));

app.get("/admin", (req, res) => {
  if (!isAuthed(req)) return res.redirect("/admin/login.html");
  res.redirect("/admin/index.html");
});

registerIndictments(app, express, requireAuthApi, indictments, async id => {
  const row = await get("SELECT * FROM cases WHERE id = ?", [id]);
  if (!row) return null;
  return { ...row, tck_articles:parseJsonField(row.tck_articles, []), timeline_data:parseJsonField(row.timeline_data, {}) };
});

let analyzing = false;
app.post("/api/admin/defense-analysis", requireAuthApi, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!req.is("application/json") || req.get("X-Defense-Analysis") !== "1") return res.sendStatus(403);
  if (!process.env.OPENAI_API_KEY || AUTH_SECRET === "change-this-secret" || ADMIN_PASSWORD === "admin135") {
    return res.status(503).json({ error: "Render ayarlarında OPENAI_API_KEY, özel AUTH_SECRET ve güvenli ADMIN_PASSWORD gerekli." });
  }
  if (analyzing) return res.status(429).json({ error: "Başka bir analiz sürüyor." });
  analyzing = true;
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    res.json(await analyzeDefense(req.body, AbortSignal.any([controller.signal, AbortSignal.timeout(300000)])));
  } catch (error) {
    if (!res.destroyed) res.status(422).json({ error: error.userMessage || "Analiz tamamlanamadı. API erişimini ve belgeyi kontrol edin." });
  } finally { analyzing = false; }
});
for (const file of ["pdfjs-dist/build/pdf.min.mjs", "pdfjs-dist/build/pdf.worker.min.mjs", "mammoth/mammoth.browser.min.js"]) {
  app.get("/admin/" + path.basename(file), requireAuthPage, (_, res) => res.sendFile(path.join(__dirname, "node_modules", file)));
}
app.use("/admin", requireAuthPage, express.static(path.join(__dirname, "public", "admin"), {
  setHeaders: (res) => {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  }
}));

app.delete("/api/cases/:id", requireAuthApi, durable(async (req, res) => {
  try {
    if (indictments && await get("SELECT id FROM cases WHERE id = ?", [req.params.id])) {
      await indictments.remove(req.params.id);
    }
    await run("DELETE FROM case_officials WHERE case_id = ?", [req.params.id]);
    await run("DELETE FROM profile_sources WHERE case_id = ?", [req.params.id]);
    await run("DELETE FROM actions WHERE case_id = ?", [req.params.id]);
    await run("DELETE FROM case_people WHERE case_id = ?", [req.params.id]);
    await run("DELETE FROM cases WHERE id = ?", [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Dava silinemedi." });
  }
}));

app.delete("/api/people/:id", requireAuthApi, durable(async (req, res) => {
  try {
    await run("DELETE FROM profile_sources WHERE person_id = ?", [req.params.id]);
    await run("DELETE FROM actions WHERE person_id = ?", [req.params.id]);
    await run("DELETE FROM case_people WHERE person_id = ?", [req.params.id]);
    await run("DELETE FROM people WHERE id = ?", [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Kişi silinemedi." });
  }
}));

app.use(express.static(path.join(__dirname, "public"), {
  setHeaders: (res) => {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  }
}));

const port = process.env.PORT || 5000;

init()
  .then(() => editorial?.restore(reprocessIbb))
  .then(async () => {
    if (!indictments) return;
    try {
      const ids = new Set((await all("SELECT id FROM cases")).map(row => row.id));
      await indictments.restore(ids, createCase);
    } catch {
      console.warn("Could not restore missing case records from private storage.");
    }
  })
  .then(() => {
    app.listen(port, process.env.HOST || "0.0.0.0", () => {
      console.log(`Server running on http://${process.env.HOST || "0.0.0.0"}:${port}`);
    });
    if (DEEP_SEARCH_WORKER_ENABLED) {
      setInterval(runDeepSearchWorkerOnce, 5000);
      setTimeout(runDeepSearchWorkerOnce, 1000);
    }
  })
  .catch((err) => {
    console.error("Failed to init database", err);
    process.exit(1);
  });
