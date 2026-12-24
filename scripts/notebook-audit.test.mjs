import test from "node:test";
import assert from "node:assert/strict";
import {auditRequests,checkQuotes,missingChecks} from "../public/admin/notebook-audit.mjs";

const intro="👤 SANIK: Örnek, görevli.\n";
const card='🚨 SUÇLAMA 1: A\nEYLEM: Eylem 1\nTCK: TCK 1\nİDDİA: A\nDELİLLER: B\nSavunma\nHer iki ihaleye ilişkin genel savunma:\n\nİlk açık itiraz (Kendisi): "Öyle değil."\n\nDiğer açık itiraz (Müdafii Av. A): "Belge yok."\n👥 OLAYLA DAHLİ OLANLAR: C';
test("long and shared actions retain every character without accepting the wrong person",()=>{
  const text=intro+card.replace("DELİLLER: B","DELİLLER: "+"abc ".repeat(3400))+"\n"+card.replace("SUÇLAMA 1","SUÇLAMA 2");
  const requests=auditRequests("Örnek",text);
  assert.equal(requests.map(r=>r.body).join(""),text);
  assert.ok(requests.every(r=>r.prompt.length<=3800));
  assert.throws(()=>auditRequests("Ör",text));
});
test("verbatim only, ignore whitespace and Unicode composition but never join files",()=>{
  const rows=checkQuotes(intro+card,[{name:"a",text:"Öyle   değil. Belge".normalize("NFD")},{name:"b",text:"yok."}]);
  assert.equal(rows.length,2);
  assert.match(rows[0],/Ortak savunma.*Birebir: a/);
  assert.match(rows[1],/Eşleşme yok/);
  assert.match(checkQuotes(intro+card.replace("Öyle değil.","Öyle değil!"),[{name:"a",text:"Öyle değil."}])[0],/Eşleşme yok/);
});
test("a 3000 character single card keeps its connections in the same request",()=>{
  const text=(intro+card).padEnd(3000,"x");
  const req=auditRequests("Örnek",text);
  assert.equal(req.length,1);
  assert.ok(req[0].prompt.endsWith(text));
});
test("missing or empty audit fields remain outstanding",()=>{
  const flat="DOSYA: [Belirsiz] İDDİA: destekli DELİL: eksik SAVUNMA: destekli BAĞLANTILAR: belirsiz EKSİK SUÇLAMA: bulunamadı";
  assert.deepEqual(missingChecks(flat),[]);
  assert.deepEqual(missingChecks(flat.replace("DELİL: eksik","DELİL:")),["DELİL"]);
  assert.deepEqual(missingChecks("**DOSYA:** belirsiz\nİDDİA: destekli\nDELİL:\nSAVUNMA: eksik\nBAĞLANTILAR: eksik"),["DELİL","EKSİK SUÇLAMA"]);
});
