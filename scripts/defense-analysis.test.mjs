import test from "node:test";
import assert from "node:assert/strict";
import { analyzeDefense } from "../defense-analysis.mjs";
import { context } from "../public/admin/analysis-text.mjs";

test("a large first file leaves room for matches from attachments", () => {
  const pages = [{documentId:"a",text:("Ada"+".".repeat(4000)).repeat(40)},
    {documentId:"b",text:"Ada ikinci belge"}];
  assert.ok(context(pages,"Ada",null,65000).some(p=>p.documentId==="b"));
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

test("long files include selected action and name without matching action prefixes", () => {
  const pages = [{text:"Eylem 390"+".".repeat(90000)+"EYLEM: 39"+".".repeat(90000)+"İSMAİL"}];
  const result = context(pages,"İsmail","39",65000).map(p=>p.text).join(" ");
  assert.match(result,/EYLEM: 39/);
  assert.match(result,/İSMAİL/);
  assert.doesNotMatch(result,/390/);
});
