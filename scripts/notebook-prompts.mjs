import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { inventory, charges, detail, merge, readInventory } from "../public/admin/notebook-prompts.mjs";
export { inventory, charges, detail, merge };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ options: {
    person: { type: "string" }, list: { type: "string" }, merge: { type: "boolean" },
  }, allowPositionals: true });
  const person = values.person?.trim();
  const read = file => readFileSync(file, "utf8");
  if ((!values.list && values.merge) || (!values.merge && positionals.length)) throw Error("Birleştirme için --list liste.txt --merge yanit1.txt ... kullanın.");
  if (!values.list) console.log(inventory(person));
  else {
    const list = read(values.list).trim();
    const { headers, overview } = list.startsWith("🚨") ? { headers: charges(list) } : readInventory(person, list);
    console.log(values.merge ? [overview, merge(person, headers, positionals.map(read))].filter(Boolean).join("\n\n")
      : headers.map(header => detail(person, header)).join("\n\n---\n\n"));
  }
}
