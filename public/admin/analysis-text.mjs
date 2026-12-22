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
export function context(pages, person, action, budget) {
  if (pages.reduce((n,p) => n + p.text.length, 0) <= budget) return pages;
  const fold = s => s.toLocaleLowerCase("tr").replace(/ı/g, "i");
  const terms = [fold(person)];
  if (/^\d+$/.test(action)) terms.unshift("eylem " + action, "eylem:" + action, "eylem: " + action);
  const groups = new Map();
  for (const term of terms) {
    for (const page of pages) {
      const text = fold(page.text);
      let i = text.indexOf(term);
      while (i >= 0) {
        if (term === terms.at(-1) || !/\d/.test(text[i + term.length])) {
          if (!groups.has(page.documentId)) groups.set(page.documentId, []);
          const group = groups.get(page.documentId);
          if (group.length >= 5000) break;
          group.push({page, i});
        }
        i = text.indexOf(term, i + term.length);
      }
    }
  }
  if (!groups.size) throw Error("Uzun belgede ad veya eylem bulunamadı. İlgili bölümü ayrı yükleyin.");
  // Interleave hits so a long first document cannot crowd out later attachments.
  const windows = [];
  for (let index = 0; ; index++) {
    const before = windows.length;
    for (const group of groups.values()) if (group[index]) windows.push(group[index]);
    if (windows.length === before) break;
  }
  const parts = [];
  let left = budget;
  const radius = Math.max(900, Math.min(7000, Math.floor(budget / windows.length / 2)));
  for (const {page,i} of windows) {
    const text = page.text.slice(Math.max(0,i-radius),i+radius);
    if (text.length > left || parts.some(p => p.text.includes(text))) continue;
    parts.push({...page,text});
    left -= text.length;
  }
  return parts;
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
