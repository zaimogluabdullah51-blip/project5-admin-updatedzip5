export function parseTck(text, explicit = false) {
  const codes = new Set();
  for (const line of text.split(/\r?\n/)) {
    // A different law ends the TCK list, even on the same line.
    const chunks = line.split(/(?<!\p{L})(TCK|CMK|TMK|HMK|VUK|CMUK|İİK|KVKK|\d{4}\s+sayılı)(?!\p{L})/giu);
    for (let i = 0; i < chunks.length; i += 2) {
      if (i === 0 ? !explicit : chunks[i - 1].toUpperCase() !== "TCK") continue;
      const list = chunks[i].replace(/^\s*(?:m(?:adde)?\.?\s*)?:?\s*/i, "");
      let article = "", paragraph = "";
      for (const part of list.split(/\s*(?:[,;]|\buyarınca\b|\bdelaleti(?:yle| ile)\b|\bve\b)\s*/iu)) {
        const m = part.match(/^(\d{1,3})(?:\/(\d+)(?:[.-](son|[a-zçğıöşü]|\d+)(?:-(\d+))?)?)?(?![\d/\p{L}])/iu);
        if (m) {
          if (article && !m[2] && /^\d+\.[a-z]/i.test(part)) {
            codes.add("TCK " + article + "/" + part.match(/^\d+\.[a-z](?:-\d+)?/i)[0].replace(".", "-").toUpperCase());
            continue;
          }
          article = m[1];
          paragraph = m[2];
          // Preserve numeric shorthand literally,
          // without guessing whether the author meant two paragraphs or a range.
          const suffix = m.slice(2).filter(Boolean).join("-").toUpperCase();
          codes.add("TCK " + article + (suffix ? "/" + suffix : ""));
        } else if (article && paragraph && /^[a-zçğıöşü]$/iu.test(part.trim())) {
          codes.add("TCK " + article + "/" + paragraph + "-" + part.trim().toUpperCase());
        }
      }
    }
  }
  return Array.from(codes);
}
