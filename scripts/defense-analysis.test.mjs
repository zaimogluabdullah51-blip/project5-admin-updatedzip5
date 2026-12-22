import test from "node:test";
import assert from "node:assert/strict";
import { analyzeDefense } from "../defense-analysis.mjs";
import { batches, combine } from "../public/admin/analysis-text.mjs";

test("all pages, even without names, survive bounded JSON requests", () => {
  const texts = ["başlangıç", "İddia ve deliller ".repeat(75000), "son ek"];
  const parts = batches(texts.map(text=>({text})));
  assert.ok(parts.length > 3);
  assert.equal(parts.flat().join(""),texts.join(""));
  assert.ok(parts.every(part=>Buffer.byteLength(JSON.stringify(part))<=340002));
});

test("reject quotations not found in defense, even when in indictment", async () => {
  const mock = async (_,options) => {
    assert.equal(JSON.parse(options.body).store,false);
    const data = {claim:"A",evidence:[],people:[],defense:[{category:"İsnadın açık reddi",speaker:"Kendisi",quote:"Hayır."}]};
    return Response.json({status:"completed",output:[{type:"message",content:[{type:"output_text",text:JSON.stringify(data)}]}]});
  };
  const input = {person:"Test",indictment:["Hayır."],defense:["Başka"],charge:{action:"1"}};
  await assert.rejects(analyzeDefense(input,null,mock),e=>e.userMessage.includes("doğrulanamadı"));
  input.defense = ["Yanıt: Hayır."];
  assert.equal((await analyzeDefense(input,null,mock)).defense[0].quote,"Hayır.");
});

test("merge repeated sources without dropping distinct actions or speakers", () => {
  const c = {title:"Test",action:"1",tck:"235",basis:"A"};
  const charges = combine([{charges:[c]},{charges:[c,{...c,action:"2"}]}],false).charges;
  assert.equal(charges.length,2);
  const a = {claim:"A",evidence:[{basis:"B"}],people:[],defense:[{speaker:"Kendisi",quote:"C"}]};
  const b = {...a,claim:"",defense:[{speaker:"Müdafii",quote:"C"}]};
  const result = combine([a,b],true);
  assert.equal(result.claim,"A");
  assert.equal(result.evidence.length,1);
  assert.equal(result.defense.length,2);
});
