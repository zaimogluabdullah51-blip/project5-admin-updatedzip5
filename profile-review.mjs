import { createHash } from "node:crypto";
import { parseTck } from "./public/admin/profile-law.js";

const caseId = "Eb_PAJu_hUEPftLeaq-Ek";
const key = name => String(name || "").normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("tr");
const unique = list => [...new Set(list)];

// These annotations are not part of the quoted testimony.
const context = {
  MFtSyvwv2nAYZtCU9n8ik: [
    "",
    "Dijital araçlara ilişkin yanıt, Adjust, Segment ve Mixpanel gibi araçların genel işlevi hakkındaki soruya verilmiştir. Belirli bir aktarımın yapıldığına dair bir beyan değildir."
  ],
  Ybt8pnXlj96s4lw_ymGmO: [
    "Oda örneği, veri tabanına erişim yetkisi ile verinin içeriği arasındaki farkı anlatan bir benzetmedir.",
    "Paylaşım yetkisine ilişkin sözler genel görev tanımıyla ilgilidir.",
    "Yükleme talebiyle ilgili yanıtta ayrıca dosyanın içeriğine bakmadığını söylüyor.",
    "Proje süreçlerine ilişkin yanıt, Nuri Ceylan ile çalışıp çalışmadığı sorusuna verilmiştir. Genel görev ve yetki açıklamaları iki uygulamayı da kapsıyor."
  ]
};

export function resolveMentions(entries, people, owner) {
  const result = [];
  for (const item of entries || []) {
    const entry = typeof item === "string" ? { name: item } : { ...item };
    const name = key(entry.name);
    if (!name) continue;
    const matches = people.filter(p => key(p.name) === name);
    const target = people.find(p => p.id === entry.personId) || (matches.length === 1 ? matches[0] : null);
    if (target && target.id === owner) continue;
    delete entry.personId;
    if (target) {
      entry.personId = target.id;
      if (!entry.roles?.some(role => role !== "unknown") && (!entry.role || entry.role === "unknown")) {
        const roles = (target.role || "").split(",").map(r => r.trim()).filter(Boolean);
        if (roles.length) entry.roles = roles;
      }
    }
    result.push(entry);
  }
  return result;
}

// Only the reviewed snapshot can receive this one-time conversion. Never
// reinterpret later editorial changes or other cases based on a name suffix.
export function reprocessIbb(data, revision = 13) {
  if (revision !== 13) return false;
  const digest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  if (digest !== "d9dc1c3c8bd04488744af42917b1ed15840f8a90d8a0069db21fd17eed427904") return false;
  const sources = data.profile_sources.filter(s => s.case_id === caseId);
  const members = new Set(data.case_people.filter(c => c.case_id === caseId).map(c => c.person_id));
  const people = data.people.filter(p => members.has(p.id));
  for (const person of people) {
    if (person.name.endsWith(" 2") && sources.some(s => s.person_id === person.id)) {
      person.name = person.name.slice(0, -2);
      person.is_draft = 1;
    }
  }
  for (const source of sources) {
    const person = people.find(p => p.id === source.person_id);
    const cards = JSON.parse(person.accusations);
    const blocks = source.source_text.split("🚨").slice(1);
    const rows = data.actions.filter(a => a.case_id === caseId && a.person_id === person.id);
    if (cards.length !== blocks.length || rows.length !== cards.length) throw Error("Card count mismatch");
    for (const [index, card] of cards.entries()) {
      const block = blocks[index];
      const matches = rows.filter(a => a.title === card.title && a.defense === card.defense && a.claim === card.claim);
      if (matches.length !== 1 || !block.includes(card.title)) throw Error("Card mismatch");
      const row = matches[0];
      const law = block.match(/^TCK:\s*(.+)$/m)[1].trim();
      const codes = parseTck(law, true).map(v => v.replace(/^TCK /, ""));
      const claim = row.claim.replace(/\n\nTCK: [^\n]+$/, "");
      if (!codes.length || !block.includes(claim)) throw Error("Claim mismatch");
      const mentions = resolveMentions(JSON.parse(row.mentioned_names), people, person.id);
      Object.assign(card, { claim, lawText: law, tckCodes: codes, mentionedNames: mentions });
      const note = context[person.id]?.[index];
      if (note) card.defenseContext = note;
      Object.assign(row, { claim, tck_codes: JSON.stringify(codes), mentioned_names: JSON.stringify(mentions) });
    }
    person.accusations = JSON.stringify(cards);
    person.tck_articles = JSON.stringify(unique(cards.flatMap(c => c.tckCodes)));
  }
  return true;
}
