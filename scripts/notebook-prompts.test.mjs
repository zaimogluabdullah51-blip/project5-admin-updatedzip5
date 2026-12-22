import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inventory, charges, detail, merge } from "./notebook-prompts.mjs";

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
const answers = list.map(h => `KİŞİ: ${person}
${h}
İDDİA: A
DELİLLER:
B
SAVUNMA:
İsnadın açık reddi (Kendisi): "Kabul etmiyorum." [Tutanak, s. 3]

Belge tarihine ilişkin itiraz (Müdafii): "Tarihe itiraz ediyoruz." [Tutanak, s. 4]
👥 OLAYLA DAHLİ OLANLAR:
C`);

test("one prompt per charge, including shared actions", () => {
  assert.doesNotMatch(inventory(person), /İDDİA:|SAVUNMA:/);
  assert.equal(list.length, 2);
  assert.ok(detail(person, list[1]).includes(list[1]));
  assert.equal(merge(person, list, [...answers].reverse()), answers.map(a => a.slice(a.indexOf("🚨"))).join("\n\n"));
});

test("reject missing, duplicate, misattributed and unlabelled answers", () => {
  assert.throws(() => merge(person, list, answers.slice(1)));
  assert.throws(() => merge(person, list, [answers[0], answers[0]]));
  for (const token of [person, "Eylem 7", "(Kendisi)", "[Tutanak, s. 3]", "açık "]) {
    assert.throws(() => merge(person, list, [answers[0].replace(token, ""), answers[1]]));
  }
});
