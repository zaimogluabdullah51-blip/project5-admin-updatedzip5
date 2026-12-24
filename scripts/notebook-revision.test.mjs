import test from "node:test";
import assert from "node:assert/strict";
import {objections,screen,sourceMatch,reviewedCard} from "../public/admin/notebook-revision.mjs";
const card='🚨 SUÇLAMA 1: A\nEYLEM: Eylem 1\nTCK: TCK 1\nİDDİA: A\nDELİLLER: B\nSavunma\nİlk açık itiraz (Kendisi): "Bu belgeyi ben imzalamadım."\n👥 OLAYLA DAHLİ OLANLAR:\nC\n\n';
const raw="İTİRAZ NO: 1 BÖLÜM: BAĞLANTILAR TÜR: Eksik MEVCUT İFADE: YOK SORUN: Üye eksik ÖNERİLEN DÜZELTME: Ali Test (Üye): Komisyon üyesi. KAYNAK: 5. İddianame s. 1 KAYNAKTAN BİREBİR ALINTI: Ali Test komisyon üyesidir.";
const doc={name:"iddianame5 - copy.pdf",text:"Ali TEST değil, Ali Test komisyon üyesidir."};
test("reject incomplete, ambiguous and ungrounded objections",()=>{
  const [item]=objections(raw);
  assert.deepEqual(objections("İTİRAZ YOK"),[]);
  assert.throws(()=>objections(raw+" İTİRAZ NO: 2"));
  assert.equal(sourceMatch(item,[doc]),doc);
  assert.equal(sourceMatch(item,[doc,doc]),null);
  assert.equal(screen(item,card,[],doc),"");
  assert.ok(screen(item,card,[],null));
  assert.ok(screen({...item,quote:"Başka kaynağın uzun bir satırı"},card,[],doc));
  assert.ok(screen({...item,section:"TCK"},card,[],doc));
});
test("verbatim dispute stays out of revision",()=>{
  const old="Bu belgeyi ben imzalamadım.";
  assert.match(screen({...objections(raw)[0],section:"SAVUNMA",old,type:"Yanlış"},card,[{text:old}]),/birebir/);
});
test("only exact additions in the nominated section survive",()=>{
  const [item]=objections(raw);
  const answer=card.trim()+"\n"+item.proposal;
  assert.equal(reviewedCard(card,answer,[item]).result,card.trim()+"\n\n"+item.proposal+"\n\n");
  for(const changed of [answer.replace("Eylem 1","Eylem 2"),answer.replace("İDDİA: A","İDDİA: B"),answer+" gizli",answer.replace("imzalamadım","imzaladım")])
    assert.throws(()=>reviewedCard(card,changed,[item]));
});
