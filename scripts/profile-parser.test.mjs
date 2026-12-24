import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const js = fs.readFileSync(new URL("../public/admin/admin.js", import.meta.url), "utf8");
const parse = Function(js.slice(js.indexOf("function cleanName"), js.indexOf("const menuItems")) +
  js.slice(js.indexOf("function parseTck(text"), js.indexOf("function formatNumberedItems")) +
  ";return parsePastedText")();

test("separates shared roles, legal references and defense subheadings", () => {
  const result = parse(`🚨 SUÇLAMA 1: Başlık
EYLEM: Eylem 140
TCK: TCK 235/2.a-2, b uyarınca 235/3.b, 53/1-2, 63, CMK 325/1
İDDİA: A
DELİLLER: B
Savunma
Her iki ihaleye ilişkin genel savunma:
"Metin"
👥 OLAYLA DAHLİ OLANLAR:
- Ayşe Can, Ali Gül ve Deniz Öz (Uzman üyeler): Açıklama.
🚨 SUÇLAMA 2: İkinci
EYLEM: Eylem 140
TCK: TCK 37 delaletiyle 252/1-3
SAVUNMA: D
Olayla Dahli Olanlar:
Bora Can (Sanık/Tanık): E
Ece Öztürk (Müdafii): F`);
  const [a,b] = result.accusations;
  assert.equal(a.defense, 'Her iki ihaleye ilişkin genel savunma:\n"Metin"');
  assert.deepEqual(a.mentionedNames.map(x => x.name), ["Ayşe Can","Ali Gül","Deniz Öz"]);
  assert.ok(a.mentionedNames.every(x => x.context.startsWith("Uzman üyeler: Açıklama")));
  assert.deepEqual(a.tckCodes, ["TCK 235/2-A-2","TCK 235/2-B","TCK 235/3-B","TCK 53","TCK 63"]);
  assert.deepEqual(b.tckCodes, ["TCK 37","TCK 252"]);
  assert.equal(b.defense, "D");
  assert.deepEqual(b.mentionedNames[0].roles, ["defendant","witness"]);
  assert.match(b.mentionedNames[1].context, /Müdafii/);
});
