import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
const out="notebook-extension";
await mkdir(out+"/local",{recursive:true});
for(const file of ["public/admin/analysis-text.mjs","node_modules/mammoth/mammoth.browser.min.js",
  "node_modules/pdfjs-dist/build/pdf.min.mjs","node_modules/pdfjs-dist/build/pdf.worker.min.mjs"]){
  await copyFile(file,out+"/local/"+file.split("/").pop());
}
await build({stdin:{contents:'export * from "./public/admin/notebook-prompts.mjs";export * from "./public/admin/notebook-audit.mjs";export * from "./public/admin/notebook-revision.mjs";',resolveDir:process.cwd()},
  bundle:true,format:"iife",globalName:"notebookPrompts",charset:"utf8",outfile:out+"/prompts.js"});
