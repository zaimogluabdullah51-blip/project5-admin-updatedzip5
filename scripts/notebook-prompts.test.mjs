import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inventory, charges, detail, merge } from "./notebook-prompts.mjs";
import { readInventory, actionPlan } from "../public/admin/notebook-prompts.mjs";

test("grouped charges expand without importing an unresolved action",()=>{
  const ids="62, 75, 82, 83, 87, 88, 91, 97";
  const raw=`👤 SANIK: Test, görevli.
⚖️ SAVCILIK SUÇLAMALARI:
Savcılık, iddia ediyor. Eylem ${ids}, 118.
🚨 SUÇLAMA 1: A EYLEM: Eylem ${ids} TCK: TCK 1
🚨 SUÇLAMA 2: B EYLEM: Eylem 118 TCK: TCK 2
KONTROL GEREKLİ: 00001681 belge 2026 Eylem 84 doğrulanamadı.`;
  const plan=actionPlan("Test",raw);
  assert.deepEqual(plan.items.map(i=>i.number),[...ids.split(", "),"118"]);
  assert.match(plan.items.at(-1).header,/SUÇLAMA 9: B\nEYLEM: Eylem 118\nTCK: TCK 2/);
  assert.match(plan.review,/Eylem 84/);
  assert.throws(()=>actionPlan("Test",raw.replace("84","118")),/hem listede/);
  assert.throws(()=>actionPlan("Test",raw.replace("Eylem 84","belge")),/Kontrol/);
});

test("separate source sections and preserve quotations", () => {
  const source = readFileSync(new URL("../public/admin/admin.js", import.meta.url), "utf8");
  const parse = Function(source.slice(source.indexOf("function parseAccusationSections"),
    source.indexOf("function parsePastedText")) + "; return parseAccusationSections")();
  for (const label of ["DELİL", "DELİLLER"]) {
    assert.deepEqual(parse(`İDDİA: A\n${label}: B savunma metni\nSavunma\n\n"C"\n\n"D"\n👥 OLAYLA DAHLİ OLANLAR: E`),
      { claim: "A", evidence: "B savunma metni", defense: '"C"\n\n"D"' });
  }
  assert.equal(parse("İDDİA: A DELİL: B SAVUNMA: C").defense, "C");
});

const person = "Test Kişisi";
const list = charges("🚨 SUÇLAMA 1: A\n\nEYLEM: Eylem 7\nTCK: TCK 1\n\n🚨 SUÇLAMA 2: B\nEYLEM: Eylem 7\nTCK: TCK 2");
test("one sourced overview for shared action, including flattened NotebookLM text", () => {
  const source = `👤 SANIK: ${person}, görevli.
⚖️ SAVCILIK SUÇLAMALARI:
Savcılık, iki isnat ileri sürüyor. Eylem 7. [PDF, s. 39]
${list.join("\n")}`;
  assert.deepEqual(readInventory(person, source.replaceAll("\n"," ")).headers, list);
  assert.throws(() => readInventory("Başka Kişi", source), /adı/);
  assert.throws(() => readInventory(person, source.replace("Eylem 7.", "Eylem 7, 39.")), /eylemler/);
  const plain = readInventory(person, source.replace("[PDF, s. 39]", ""));
  assert.deepEqual(readInventory(person, source), plain);
  assert.match(readInventory(person, source.replace("görevli.", "[Sanık] [Tutuklu] [18.08.2026 tarihli savunma, giriş]")).overview, /\[Sanık\] \[Tutuklu\]\n/);
  assert.throws(() => readInventory(person, list.join("\n")), /özet/);
});
const answers = list.map(h => `KİŞİ: ${person}
${h}
İDDİA: A
DELİLLER:
B
SAVUNMA:
İsnadın açık reddi (Kendisi): "Kabul etmiyorum."

Belge tarihine ilişkin itiraz (Müdafii): "Tarihe itiraz ediyoruz."
👥 OLAYLA DAHLİ OLANLAR:
C`);

test("one prompt per charge, including shared actions", () => {
  assert.doesNotMatch(inventory(person), /İDDİA:|SAVUNMA:/);
  assert.equal(list.length, 2);
  assert.ok(detail(person, list[1]).includes(list[1]));
  assert.equal(merge(person, list, [...answers].reverse()), answers.map(a => a.slice(a.indexOf("🚨"))).join("\n\n"));
});

test("detail keeps the full format example separate from each person's charge", () => {
  const prompts = list.map((header,i) => detail("Kişi " + i, header));
  const examples = prompts.map((prompt,i) => {
    assert.ok(prompt.includes("KİŞİ: Kişi " + i));
    assert.ok(prompt.includes(list[i]));
    assert.ok(!prompt.includes(list[1-i]));
    assert.match(prompt, /TAM OLARAK/);
    const sample = prompt.split("--- BİÇİM ÖRNEĞİ ---")[1].split("--- ÖRNEK SONU ---")[0];
    assert.match(sample, /Eylem 39[\s\S]*TCK 235[\s\S]*İDDİA:[\s\S]*DELİLLER:[\s\S]*Fiyat Farkı Tespiti[\s\S]*İlknur Irmak[\s\S]*Savunma[\s\S]*OLAYLA DAHLİ OLANLAR:[\s\S]*Ceyhan Kayhan[\s\S]*Savaş Çetinkaya/);
    assert.equal(sample.match(/\(Kendisi\): "/g).length, 3);
    const header = sample.trim().split("İDDİA:")[0].split("\n").slice(1).filter(Boolean).join("\n");
    const result = merge("Örnek Kişi", [header], [sample]);
    assert.equal(result.slice(result.indexOf("İDDİA:")), sample.slice(sample.indexOf("İDDİA:")).trimEnd());
    return sample;
  });
  assert.equal(examples[0], examples[1]);
  assert.match(inventory(person), /⚖️ SAVCILIK SUÇLAMALARI:[\s\S]*Rana Uysal[\s\S]*Eylem 39, 40, 41, 42, 43/);
  const formatted = answers.map(a => a.replace("SAVUNMA:", "Savunma"));
  assert.equal(merge(person, list, formatted), formatted.map(a => a.slice(a.indexOf("🚨"))).join("\n\n"));
});

test("detail fits a 3300 character prompt with a long charge and accepts inline labels", () => {
  assert.ok(detail(person, list[0] + "x".repeat(240)).length <= 3300);
  const flat = answers.map(a => a.replace(/\n(?=🚨|EYLEM:|TCK:)/gu, " "));
  assert.equal(merge(person, list, flat), merge(person, list, answers));
});

test("reject missing, duplicate, misattributed and unlabelled answers", () => {
  assert.throws(() => merge(person, list, answers.slice(1)));
  assert.throws(() => merge(person, list, [answers[0], answers[0]]));
  for (const token of [person, "Eylem 7", "(Kendisi)", "Kabul etmiyorum.", "açık "]) {
    assert.throws(() => merge(person, list, [answers[0].replace(token, ""), answers[1]]));
  }
});
