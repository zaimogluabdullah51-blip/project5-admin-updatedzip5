const limit = 25000;

// Conservative X weights: count joined emoji individually and never discount long URLs.
export function postSize(text) {
  let size = 0;
  for (const c of text.normalize("NFC")) {
    const n = c.codePointAt(0);
    size += n <= 4351 || (n >= 8192 && n <= 8205) || (n >= 8208 && n <= 8223) ||
      (n >= 8242 && n <= 8247) ? 1 : 2;
  }
  for (const [url] of text.matchAll(/(?:https?:\/\/|www\.)[^\s]+/giu)) {
    size += Math.max(0, 23 - url.length);
  }
  return size;
}

export function splitPosts(text) {
  if (!text.trim()) return [];
  if (postSize(text) <= limit) return [text];
  const budget = limit - 24; // Reserve space for the part number.
  const parts = [];
  let current = "", used = 0;
  const boundaries = [/(?=^🚨\s*SUÇLAMA)/mu, /(?<=\n\n)/u, /(?<=\n)/u, /(?<=\s)/u];
  function append(block, level = 0) {
    const size = postSize(block);
    if (size > budget && level < boundaries.length) {
      for (const piece of block.split(boundaries[level])) append(piece, level + 1);
      return;
    }
    if (size > budget) {
      const segmenter = new Intl.Segmenter("tr", {granularity:"grapheme"});
      for (const {segment} of segmenter.segment(block)) {
        if (postSize(segment) > budget) throw Error("Tek bir karakter gönderi sınırını aşıyor.");
        append(segment, level);
      }
      return;
    }
    if (used + size > budget) {
      parts.push(current);
      current = "";
      used = 0;
    }
    current += block;
    used += size;
  }
  append(text);
  if (current) parts.push(current);
  return parts.map((part, i) => (i+1) + "/" + parts.length + "\n\n" + part);
}

export function intent(text) {
  const url = "https://x.com/intent/tweet?text=" + encodeURIComponent(text);
  return url.length <= 6000 ? url : null;
}

function init() {
  const el = id => document.getElementById(id);
  const source = el("parse-input");
  const dialog = el("share-dialog");
  const preview = el("share-preview");
  const select = el("share-part");
  const note = el("share-note");
  const open = el("share-open");
  let parts = [];

  function render() {
    const text = parts[select.selectedIndex];
    preview.value = text;
    el("share-count").textContent = postSize(text).toLocaleString("tr") + " / 25.000";
    const direct = intent(text);
    open.textContent = direct ? "X’te aç" : "Kopyala ve X’te aç";
    note.textContent = direct ? "Son onay X’te." :
      "Uzun metin panoya kopyalanır. X’te gönderi alanına yapıştırıp kontrol edin.";
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(preview.value);
      note.textContent = "Kopyalandı. X’te gönderi alanına yapıştırabilirsiniz.";
      return true;
    } catch {
      preview.select();
      note.textContent = "Pano izni yok. Seçili metni elle kopyalayın.";
      return false;
    }
  }
  select.onchange = render;
  el("share-copy").onclick = copy;
  el("share-close").onclick = () => dialog.close();
  dialog.onclose = () => {
    parts = [];
    preview.value = "";
    select.replaceChildren();
  };
  open.onclick = async () => {
    const url = intent(preview.value);
    // Open synchronously to preserve the user's click; never give X an opener.
    const copying = !url && copy();
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    if (copying && !await copying) {
      tab?.close();
      return;
    }
    if (!tab || tab.closed) {
      note.textContent = "X sekmesi açılamadı. Tarayıcıda açılır pencerelere izin verin.";
      return;
    }
    tab.location.replace(url || "https://x.com/compose/post");
  };
  el("profile-share").onclick = () => {
    if (!source.value.trim()) {
      source.focus();
      el("profile-save-status").textContent = "Paylaşılacak metin yok. Yapıştır ve Ayrıştır alanını doldurun.";
      return;
    }
    parts = splitPosts(source.value);
    select.replaceChildren(...parts.map((part, i) => {
      const actions = [...part.matchAll(/^EYLEM:\s*Eylem\s+(\d+)/gmi)].map(m => m[1]);
      const label = actions.length ? " · Eylem " + actions.join(", ") : "";
      return new Option("Bölüm " + (i+1) + "/" + parts.length + label, String(i));
    }));
    select.hidden = parts.length === 1;
    render();
    dialog.showModal();
    if (parts.length === 1) open.click();
  };
}

if (typeof document !== "undefined") init();
