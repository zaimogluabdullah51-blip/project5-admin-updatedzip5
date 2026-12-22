import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { inventory, charges, detail, merge } from "../public/admin/notebook-prompts.mjs";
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
    const headers = charges(read(values.list));
    console.log(values.merge ? merge(person, headers, positionals.map(read))
      : headers.map(header => detail(person, header)).join("\n\n---\n\n"));
  }
}
