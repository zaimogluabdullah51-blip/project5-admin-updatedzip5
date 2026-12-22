import { inventory, charges, detail, merge } from "./notebook-prompts.mjs";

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
  resetAnalysis();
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

el("files").onchange = event => {
  const added = Array.from(event.target.files);
  event.target.value = "";
  if (added.some(file => !/\.(pdf|docx|txt)$/i.test(file.name) || !file.size)) {
    el("status").textContent = "Yalnızca boş olmayan PDF, DOCX veya TXT dosyaları eklenebilir.";
    return;
  }
  if (!added.length) return;
  files.push(...added);
  dirty = true;
  draw();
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

let person, headers, answers;
const output = el("output").querySelector("textarea");
function resetAnalysis() {
  person = "";
  headers = [];
  answers = [];
  el("steps").hidden = el("output").hidden = true;
  el("answer").value = el("prompt").value = output.value = "";
  el("feedback").textContent = "";
}
name.addEventListener("input", resetAnalysis);
el("start").onclick = () => {
  if (!name.value.trim()) return name.focus();
  if (!el("steps").hidden && !confirm("Mevcut analiz sıfırlansın mı?")) return;
  resetAnalysis();
  person = name.value.trim();
  el("prompt").value = inventory(person);
  el("label").textContent = "NotebookLM yanıtı: suçlama listesi";
  el("next").textContent = "Suçlamaları sırayla incele";
  el("steps").hidden = false;
};
el("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(el("prompt").value);
    el("feedback").textContent = "Sorgu kopyalandı.";
  } catch {
    el("prompt").select();
    el("feedback").textContent = "Sorguyu elle kopyalayın.";
  }
};
el("next").onclick = () => {
  try {
    if (!person || person !== name.value.trim()) throw Error("Kişi değişti. Analizi yeniden başlatın.");
    const text = el("answer").value;
    if (!headers.length) {
      headers = charges(text);
    } else {
      merge(person, [headers[answers.length]], [text]);
      answers.push(text);
    }
    el("feedback").textContent = el("answer").value = "";
    if (answers.length === headers.length) {
      output.value = merge(person, headers, answers);
      el("steps").hidden = true;
      el("output").hidden = false;
      return;
    }
    el("prompt").value = detail(person, headers[answers.length]);
    el("label").textContent = "Suçlama yanıtı " + (answers.length + 1) + " / " + headers.length;
    el("next").textContent = answers.length + 1 === headers.length ? "Taslağı birleştir" : "Sonraki suçlama";
  } catch (error) { el("feedback").textContent = error.message; }
};
