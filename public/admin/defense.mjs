const el = id => document.getElementById("defense-" + id);
const form = document.getElementById("profile-form");
const active = document.getElementById("active-case");
const name = form.elements.namedItem("name");
const key = () => [active.value, form.elements.namedItem("editId").value];
let files = [], dirty = false, generation = 0;

async function documents(id, value) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("dcc-defense", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("files", value ? "readwrite" : "readonly");
      const store = tx.objectStore("files");
      const request = !value ? store.get(id) : value.length ? store.put(value, id) : store.delete(id);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

function draw() {
  invalidate();
  el("list").replaceChildren();
  files.forEach((file, index) => {
    const row = document.createElement("div");
    const download = document.createElement("button");
    download.type = "button";
    download.className = "btn ghost";
    download.textContent = file.name;
    download.title = "Belgeyi indir";
    download.onclick = () => {
      const link = document.createElement("a");
      link.download = file.name;
      link.href = URL.createObjectURL(file);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    };
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn ghost";
    remove.textContent = "Kaldır";
    remove.onclick = () => { files.splice(index, 1); dirty = true; draw(); };
    row.append(download, remove);
    el("list").append(row);
  });
  el("status").textContent = dirty ? "Belge değişiklikleri profil kaydedildiğinde uygulanır." : "";
}

async function selectProfile() {
  const ticket = ++generation;
  files = [];
  dirty = false;
  draw();
  const id = key();
  el("files").disabled = id.every(Boolean);
  if (!el("files").disabled) return;
  try {
    const stored = await documents(id);
    if (ticket !== generation) return;
    files = stored || [];
    draw();
    el("files").disabled = false;
  } catch {
    if (ticket === generation) el("status").textContent = "Yerel belgeler açılamadı.";
  }
}

function addFiles(added) {
  if (el("files").disabled) return;
  if (added.some(file => !/\.(pdf|docx|txt)$/i.test(file.name) || !file.size)) {
    el("status").textContent = "Yalnızca boş olmayan PDF, DOCX veya TXT dosyaları eklenebilir.";
    return;
  }
  if (!added.length) return;
  files.push(...added);
  dirty = true;
  draw();
}
el("files").onchange = event => {
  addFiles(Array.from(event.target.files));
  event.target.value = "";
};
const drop = el("drop");
drop.ondragover = event => {
  event.preventDefault();
  const enabled = !el("files").disabled;
  event.dataTransfer.dropEffect = enabled ? "copy" : "none";
  drop.classList.toggle("dragging",enabled);
};
drop.ondragleave = event => {
  if (!drop.contains(event.relatedTarget)) drop.classList.remove("dragging");
};
drop.ondrop = event => {
  event.preventDefault();
  drop.classList.remove("dragging");
  addFiles(Array.from(event.dataTransfer.files));
};
window.prepareDefenseSave = caseId => {
  if (!dirty) return;
  if (!caseId) { alert("Savunma belgesi için aktif dava seçin."); return false; }
  const snapshot = files.slice();
  return personId => documents([String(caseId), String(personId)], snapshot);
};
form.addEventListener("profile-selected", selectProfile);
form.addEventListener("reset", () => queueMicrotask(selectProfile));
active.addEventListener("change", selectProfile);

import { extract, batches, combine, header, block } from "./analysis-text.mjs";
import { inventory, readInventory, detail, merge } from "./notebook-prompts.mjs";

const parser = document.getElementById("parse-input");
const answer = el("answer"), promptBox = el("prompt"), feedback = el("feedback");
let notebook;
function resetNotebook() {
  notebook = null;
  el("start").hidden = false;
  el("steps").hidden = true;
  answer.value = promptBox.value = feedback.textContent = "";
}
form.addEventListener("profile-selected", resetNotebook);
form.addEventListener("reset", resetNotebook);
active.addEventListener("change", resetNotebook);
name.addEventListener("input", resetNotebook);

function showStep() {
  const {index, headers, person, drafts} = notebook;
  el("start").hidden = true;
  el("steps").hidden = false;
  el("stage").textContent = index === 0 ? "1. Savcılık özeti ve suçlama listesi · " + person
    : "2. Suçlama " + index + " / " + headers.length + " · " + headers[index-1].split("\n")[0].split(": ").slice(1).join(": ");
  promptBox.value = index === 0 ? inventory(person) : detail(person,headers[index-1]);
  answer.value = drafts[index] || "";
  el("back").hidden = !index;
  el("next").textContent = !index ? "Listeyi kontrol et ve devam et"
    : index === headers.length ? "Birleştir ve ayrıştırma alanına aktar" : "Sonraki suçlama";
  feedback.textContent = "";
}
el("start").onclick = () => {
  if (!active.value) return active.focus();
  if (!name.value.trim()) return name.focus();
  notebook = {person:name.value.trim(),caseId:active.value,index:0,headers:[],drafts:[]};
  showStep();
};
el("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(promptBox.value);
    feedback.textContent = "Sorgu kopyalandı.";
  } catch {
    promptBox.select();
    feedback.textContent = "Sorgu seçildi. Elle kopyalayın.";
  }
};
el("back").onclick = () => {
  notebook.drafts[notebook.index] = answer.value;
  notebook.index--;
  showStep();
};
el("next").onclick = () => {
  const n = notebook;
  if (!n || n.person !== name.value.trim() || n.caseId !== active.value) return resetNotebook();
  try {
    const text = answer.value.trim();
    if (!text) throw Error("NotebookLM yanıtını yapıştırın.");
    if (!n.index) {
      if (text === "Açık isnat bulunamadı.") return feedback.textContent = text;
      const {headers, overview} = readInventory(n.person, text);
      if (n.headers.length && headers.join("\n") !== n.headers.join("\n")) {
        if (!confirm("Suçlama listesi değişti. Önceki ayrıntı yanıtları temizlensin mi?")) return;
        n.drafts = [];
      }
      n.headers = headers;
      n.overview = overview;
    } else {
      merge(n.person,[n.headers[n.index-1]],[text]);
    }
    n.drafts[n.index] = text;
    if (n.index < n.headers.length) {
      n.index++;
      return showStep();
    }
    const merged = merge(n.person,n.headers,n.drafts.slice(1));
    if (parser.value.trim() && !confirm("Yapıştır ve Ayrıştır alanındaki mevcut metin değiştirilsin mi?")) return;
    const option = active.selectedOptions[0];
    const title = [option.dataset.caseNumber, option.textContent.trim()].filter(Boolean).join(" ");
    parser.value = [title && "📂 " + title, n.overview, merged].filter(Boolean).join("\n\n");
    parser.dataset.generated = "true";
    feedback.textContent = "Taslak aktarıldı. Alıntıları kaynaklarıyla kontrol edin. Henüz kaydedilmedi.";
    parser.focus();
  } catch (error) { feedback.textContent = error.message; }
};
function clearGenerated() {
  if (parser.dataset.generated === "true") parser.value = "";
  delete parser.dataset.generated;
}
form.addEventListener("profile-selected", clearGenerated);
form.addEventListener("reset", clearGenerated);
active.addEventListener("change", clearGenerated);
name.addEventListener("input", clearGenerated);
parser.addEventListener("input", () => {
  if (!parser.value.trim()) delete parser.dataset.generated;
});
let pending, session, savedCase;
const status = message => { el("progress").textContent = message; };
function invalidate() {
  pending?.abort();
  session = null;
  el("review").replaceChildren();
  el("analyze").hidden = true;
  status("");
}
const endpoint = id => "/api/admin/cases/" + encodeURIComponent(id) + "/indictment";
const documentNames = info => "İddianame ve ekleri: " + info.documents.map(doc=>doc.name).join(" · ");
async function caseInfo(id) {
  const res = await fetch(endpoint(id));
  if (!res.ok) throw Error("Dava iddianamesine erişilemedi.");
  return res.json();
}
async function showCase() {
  const id = active.value;
  if (savedCase !== id) {
    invalidate();
    clearGenerated();
    savedCase = id;
  }
  const label = el("stored");
  label.textContent = id ? "İddianame kontrol ediliyor…" : "Dava seçin.";
  if (!id) return;
  try {
    const info = await caseInfo(id);
    if (active.value !== id) return;
    if (session && session.version !== info?.version) invalidate();
    label.textContent = info?.documents.length ? documentNames(info) : "İddianame yok. Davalar bölümünden ekleyin.";
  } catch (err) {
    if (active.value === id) label.textContent = err.message;
  }
}
active.addEventListener("cases-loaded", showCase);
window.addEventListener("case-documents-changed", event => {
  if (event.detail === active.value) {
    invalidate();
    showCase();
  }
});
active.addEventListener("change", showCase);
name.addEventListener("input", invalidate);
form.addEventListener("profile-parsed", invalidate);
showCase();

async function run(task) {
  if (pending) return;
  pending = new AbortController();
  el("inventory").disabled = el("analyze").disabled = true;
  el("stop").hidden = false;
  try { await task(pending.signal); }
  catch (err) { status(pending.signal.aborted ? "Analiz durduruldu." : err.message); }
  finally {
    pending = null;
    el("inventory").disabled = el("analyze").disabled = false;
    el("stop").hidden = true;
  }
}
el("stop").onclick = () => pending?.abort();

async function ask(s, signal, charge) {
  const results = [];
  for (let i=0; i<s.count; i++) {
    signal.throwIfAborted();
    if (s.person !== name.value.trim() || s.id !== active.value) throw Error("Kişi veya dava değişti.");
    status((charge ? "Eylem " + charge.action : "Eylemler listeleniyor") + " · Bölüm " + (i+1) + "/" + s.count);
    const indictment = [...s.parts[i % s.parts.length]];
    const defense = s.replies[i] || [];
    if (charge && !indictment.some(text=>text.includes(charge.basis))) indictment.push(charge.basis);
    results.push(await requestPart(s.person, indictment, defense, charge, signal));
  }
  return {result:combine(results,!!charge), defense:s.defense};
}

async function requestPart(person, indictment, defense, charge, signal) {
  const response = await fetch("/api/admin/defense-analysis", {
    method: "POST", signal, headers: {"Content-Type":"application/json","X-Defense-Analysis":"1"},
    body: JSON.stringify({ person, indictment, defense, charge })
  });
  if (response.status === 401) throw Error("Yeniden giriş yapın.");
  const result = await response.json();
  signal.throwIfAborted();
  if (!response.ok) throw Error(result.error || "Analiz başarısız.");
  return result;
}

el("inventory").onclick = () => {
  invalidate();
  run(async signal => {
    const id = active.value, person = name.value.trim();
    if (!id || !person || !files.length) throw Error("Dava seçin, ad soyad girin ve savunma ekleyin.");
    const info = await caseInfo(id);
    if (!info?.documents.length) throw Error("Davalar bölümünden iddianame ekleyin.");
    if (id !== active.value || signal.aborted) return;
    el("stored").textContent = documentNames(info);
    status("Belgeler okunuyor…");
    const unreadable = [];
    async function read(file, label) {
      const pages = await extract(file);
      signal.throwIfAborted();
      pages.forEach((p,i)=>{ if (!p) unreadable.push(label + " s. " + (i+1)); });
      if (!pages.some(Boolean)) throw Error(label + " okunamadı. Metin veya OCR gerekli.");
      return pages.map((text,i) => ({text, ref:label + (/\.pdf$/i.test(file.name) ? " s. " + (i+1) : "")})).filter(p=>p.text);
    }
    const s = {id,person,version:info.version,indictment:[], defense:[]};
    for (const [index, doc] of info.documents.entries()) {
      status("Okunuyor: " + (index+1) + "/" + info.documents.length + " · " + doc.name);
      const download = await fetch(endpoint(id) + "?download=1&document=" + encodeURIComponent(doc.id),
        {signal, headers:{"If-Match":info.version}});
      if (!download.ok) throw Error(doc.name + " alınamadı. Belge listesini kontrol edin.");
      const pages = await read(new File([await download.blob()],doc.name), (index+1) + ". " + doc.name);
      for (const page of pages) s.indictment.push({...page, documentId:doc.id});
    }
    for (const [i,f] of files.entries()) s.defense.push(...await read(f,"Savunma " + (i+1)));
    if (unreadable.length) throw Error("Metinsiz sayfa sayısı: " + unreadable.length + ". OCR veya boş sayfa kontrolü gerekli: " + unreadable.slice(0,5).join(", "));
    s.parts = batches(s.indictment);
    s.replies = batches(s.defense);
    s.count = Math.max(s.parts.length,s.replies.length);
    if (s.count > 1 && !confirm("Tüm belgelerin metni OpenAI’a gönderilecek. Listeleme için " + s.count + " ücretli API isteği yapılsın mı?")) return status("Analiz başlatılmadı.");
    const {result} = await ask(s, signal);
    if (!result.charges.length) return status("Açık isnat bulunamadı.");
    session = s;
    el("review").textContent = "İddianameyle karşılaştırın. Seçilen her suçlama için ayrı bir API isteği gönderilir.";
    s.items = result.charges.map((charge,i) => {
      const label = document.createElement("label"), check = document.createElement("input");
      check.type = "checkbox";
      check.checked = true;
      const ref = s.indictment.find(p=>p.text.includes(charge.basis))?.ref;
      label.append(check, header(charge,i) + "\n" + ref + ": " + charge.basis);
      el("review").append(label);
      return {charge,check};
    });
    el("analyze").hidden = false;
    status(s.items.length + " suçlama bulundu.");
  });
};
el("analyze").onclick = () => run(async signal => {
  const s = session, chosen = s.items.filter(x=>x.check.checked);
  if ((await caseInfo(s.id))?.version !== s.version) throw Error("İddianame değişti. Eylemleri yeniden listeleyin.");
  if (!chosen.length) throw Error("En az bir suçlama seçin.");
  const previous = parser.value;
  if (previous.trim() && !confirm("Analiz tamamlandığında ayrıştırma alanındaki metin değiştirilsin mi?")) return;
  const requests = chosen.filter(item=>!item.answer).length * s.count;
  if (s.count > 1 && requests && !confirm("Seçilen suçlamalar için toplam " + requests + " ücretli API isteği yapılsın mı?")) return;
  const blocks = [];
  for (const [i,item] of chosen.entries()) {
    status("2/2 · Suçlama " + (i+1) + " / " + chosen.length);
    if (!item.answer) item.answer = await ask(s, signal, item.charge);
    blocks.push(block(item.charge,i,item.answer.result,item.answer.defense));
  }
  if (previous !== parser.value || chosen.some(x=>!x.check.checked) || chosen.length !== s.items.filter(x=>x.check.checked).length)
    throw Error("Seçim veya metin değişti. Aktarmak için tekrar analiz düğmesine basın.");
  parser.dataset.generated = "true";
  parser.value = "👤 SANIK: " + s.person + "\n\n⚖️ SAVCILIK SUÇLAMALARI:\n" +
    chosen.map(x=>x.answer.result.claim).join("\n") + "\n\n" + blocks.join("\n\n");
  status("Taslak hazır. Konuşanları, eylemleri ve alıntıları kaynakla karşılaştırıp Ayrıştır’a basın. Henüz kaydedilmedi.");
  parser.focus();
});
