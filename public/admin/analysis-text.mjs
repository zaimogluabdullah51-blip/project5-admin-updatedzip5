export async function extract(file) {
  const clean = text => text.replace(/\s+/gu, " ").trim();
  if (/\.pdf$/i.test(file.name)) {
    const pdf = await import("./pdf.min.mjs");
    pdf.GlobalWorkerOptions.workerSrc = new URL("./pdf.worker.min.mjs", import.meta.url).href;
    const doc = await pdf.getDocument({data: await file.arrayBuffer(), isEvalSupported: false}).promise;
    const pages = [];
    try {
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const text = await page.getTextContent();
        pages.push(clean(text.items.map(item => item.str).join(" ")));
        page.cleanup();
      }
      return pages;
    } finally { await doc.destroy(); }
  }
  if (/\.docx$/i.test(file.name)) {
    if (!window.mammoth) await import("./mammoth.browser.min.js");
    return [clean((await window.mammoth.extractRawText({arrayBuffer: await file.arrayBuffer()})).value)];
  }
  if (/\.txt$/i.test(file.name)) return [clean(await file.text())];
  throw Error("PDF, DOCX veya TXT seçin.");
}

// Keep page origins local; never send filenames to the model.
// Bound each JSON request in bytes, never the total amount of evidence.
export function batches(pages, limit = 340000) {
  const encoder = new TextEncoder();
  const groups = [];
  let group = [], bytes = 0;
  function add(text) {
    const size = encoder.encode(JSON.stringify(text)).length + 1;
    if (size > limit) {
      let mid = Math.floor(text.length / 2);
      if (/[\uDC00-\uDFFF]/.test(text[mid])) mid++;
      const space = text.lastIndexOf(" ", mid);
      if (space > mid / 2) mid = space;
      add(text.slice(0,mid));
      add(text.slice(mid));
      return;
    }
    if (bytes + size > limit) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(text);
    bytes += size;
  }
  for (const page of pages) add(page.text);
  if (group.length) groups.push(group);
  return groups;
}

export function combine(results, detail) {
  const unique = (field,key) => [...new Map(results.flatMap(r=>r[field]).map(v=>[key(v),v])).values()];
  if (!detail) return {charges:unique("charges", c=>JSON.stringify([
    c.action,c.tck,c.title,c.action === "Belirtilmemiş" ? c.basis : ""
  ]))};
  return {
    claim:[...new Set(results.map(r=>r.claim.trim()).filter(Boolean))].join(" "),
    evidence:unique("evidence", e=>e.basis),
    defense:unique("defense", d=>JSON.stringify([d.speaker,d.quote])),
    people:unique("people", p=>JSON.stringify([p.name,p.role,p.involvement]))
  };
}

export function header(c, i) {
  return "🚨 SUÇLAMA " + (i+1) + ": " + c.title + "\nEYLEM: " +
    (/^\d+$/.test(c.action) ? "Eylem " : "") + c.action + "\nTCK: " + (c.tck || "Belirtilmemiş");
}

export function block(c, i, result, defense) {
  const missing = "İncelenen bölümlerde bulunamadı.";
  const quotes = result.defense.map(d => {
    const page = defense.find(p => p.text.includes(d.quote));
    if (!page) throw Error("Alıntı eşleşmedi.");
    return d.category + " (" + d.speaker + '): "' + d.quote + '" [' + page.ref + "]";
  });
  return [header(c,i), "İDDİA: " + (result.claim || missing),
    "DELİLLER:\n" + (result.evidence.map(e => e.description).join("\n") || missing),
    "SAVUNMA:\n" + (quotes.join("\n\n") || missing),
    "👥 OLAYLA DAHLİ OLANLAR:\n" + (result.people.map(p => p.name + " (" + p.role + "): " + p.involvement).join("\n") || missing)
  ].join("\n\n");
}
