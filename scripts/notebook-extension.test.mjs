import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const source=file=>readFileSync(new URL("../"+file,import.meta.url),"utf8");
test("Notebook pilot: one inventory and two details into real parser input, no external services",async t=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const chat=await browser.newPage();
  await chat.route("**/*",route=>route.fulfill({contentType:"text/html",body:
    '<title>Test</title><textarea aria-label="Query box"></textarea><button aria-label="Submit">Submit</button>'}));
  await chat.goto("https://notebook.google.com/notebook/test");
  await chat.evaluate(()=>{
    window.chrome.runtime={onMessage:{addListener(fn){window.onRequest=fn;}}};
    const headers=[1,2].map(i=>"🚨 SUÇLAMA "+i+": Test\nEYLEM: Eylem "+i+"\nTCK: TCK 235");
    window.calls=[];
    window.addSource=(name,checked)=>{
      const row=document.createElement("div");
      row.dataset.testid="source-item";
      row.innerHTML='<button></button><input type="checkbox">';
      row.firstChild.setAttribute("aria-label",name);
      row.lastChild.checked=checked;
      document.body.append(row);
    };
    for(let i=1;i<=5;i++) window.addSource(i+".pdf",i!==4);
    window.addSource("other.docx",true);
    const add=document.createElement("button");
    add.setAttribute("aria-label","Add source");
    document.body.append(add);
    add.onclick=()=>{
      document.title="Adding sources";
      const dialog=document.createElement("add-sources-dialog");
      dialog.innerHTML='<button>Upload files</button><div class="xap-uploader-dropzone drop-zone"></div>';
      const input=document.createElement("input");
      input.type="file";
      input.multiple=true;
      document.body.append(input);
      dialog.firstChild.onclick=e=>{if(e.isTrusted)setTimeout(()=>input.click(),100);};
      dialog.lastChild.ondrop=()=>window.unexpectedDrop=true;
      input.onchange=e=>{
        const file=e.target.files[0];
        const all=Array.from(e.target.files);
        window.uploads=(window.uploads||0)+1;
        window.batch=all.map(f=>[f.name,f.size]);
        window.uploadSize=file.size;
        input.remove();
        const sources=document.createElement("button");
        sources.setAttribute("role","tab");
        sources.setAttribute("aria-selected","false");
        sources.textContent="Sources";
        sources.onclick=()=>{
          sources.setAttribute("aria-selected","true");
          for(const item of all) window.addSource(item.name.normalize("NFD"),false);
          const pending=document.body.lastElementChild;
          const checkbox=pending.lastChild;
          checkbox.remove();
          setTimeout(()=>pending.append(checkbox),600);
          sources.remove();
        };
        document.body.append(sources);
        dialog.remove();
      };
      document.body.append(dialog);
    };
    document.querySelector("textarea").oninput=()=>{
      const submit=document.querySelector('[aria-label=Submit]');
      submit.disabled=true;
      setTimeout(()=>{submit.disabled=false;},700);
    };
    document.querySelector('[aria-label=Submit]').onclick=()=>{
      const input=document.querySelector("textarea");
      window.calls.push(input.value);
      document.title="Thinking "+window.calls.length;
      input.value="";
      const i=window.calls.length-2;
      const row=document.createElement("div");
      row.className="to-user-container";
      row.innerHTML='<div class="message-text-content"></div><button title="Copy">Copy</button>';
      const response=i>=2 ? "DOSYA: belirsiz\nİDDİA: destekli" : i<0 ? "👤 SANIK: Test\n⚖️ SAVCILIK SUÇLAMALARI:\nSavcılık, iki isnat ileri sürüyor. Eylem 1, 2. [PDF s. 3]\n\n"+headers.join("\n\n") :
        'KİŞİ: Test\n'+headers[i]+'\nİDDİA: A\nDELİLLER: B\nSAVUNMA:\nİsnadın açık reddi (Kendisi): "Hayır." [Tutanak, s. 1]\n👥 OLAYLA DAHLİ OLANLAR: C';
      for (const part of response.split("\n\n")) {
        const paragraph=document.createElement("div");
        paragraph.className="paragraph normal";
        paragraph.textContent=part;
        row.firstChild.append(paragraph);
      }
      document.body.append(row);
    };
  });
  await chat.addScriptTag({content:source("notebook-extension/picker.js")});
  // Exercise the DOM handoff across Chrome's page/extension world boundary.
  const session=await chat.context().newCDPSession(chat);
  const {frameTree}=await session.send("Page.getFrameTree");
  const {executionContextId}=await session.send("Page.createIsolatedWorld",{frameId:frameTree.frame.id});
  const checkPicker=async missing=>{
    await chat.evaluate(missing=>{
      const dialog=document.createElement("add-sources-dialog");
      dialog.innerHTML="<button>Upload files</button>";
      document.body.append(dialog);
      const input=document.createElement("input");
      input.type="file";
      input.onchange=()=>window.testFile=input.files[0].name;
      window.testFile=null;
      window.beforePicker=HTMLInputElement.prototype.click;
      if(!missing) dialog.firstChild.onclick=()=>input.click();
    },missing);
    const result=await session.send("Runtime.evaluate",{contextId:executionContextId,awaitPromise:true,expression:`(async()=>{
      const button=document.querySelector("add-sources-dialog button");
      let input;
      const opened=new Promise(resolve=>button.addEventListener("davatakibi-picker-ready",e=>{input=e.relatedTarget;resolve();}));
      button.dispatchEvent(new CustomEvent("davatakibi-open-picker",{bubbles:true}));
      await opened;
      if(!(input instanceof HTMLInputElement)) return false;
      const dt=new DataTransfer();
      dt.items.add(new File(["test"],"test.docx"));
      input.files=dt.files;
      input.dispatchEvent(new Event("change"));
      return true;
    })()`});
    assert.equal(result.result.value,!missing);
    assert.equal(await chat.evaluate(()=>{
      document.querySelector("add-sources-dialog").remove();
      return window.beforePicker===HTMLInputElement.prototype.click && window.testFile;
    }),missing?null:"test.docx");
  };
  await checkPicker(false);
  await checkPicker(true);
  await chat.addScriptTag({content:source("notebook-extension/sources.js")});
  await chat.addScriptTag({content:source("notebook-extension/notebook.js")});
  await page.exposeFunction("send",msg=>chat.evaluate(data=>new Promise(resolve=>window.onRequest(data,{},resolve)),msg));
  await page.route("**/*",route=>{
    const file=new URL(route.request().url()).pathname.split("/").pop();
    if (file==="mammoth.browser.min.js")return route.fulfill({body:source("notebook-extension/local/"+file),contentType:"text/javascript"});
    if (!["index.html","defense.mjs","analysis-text.mjs","notebook-prompts.mjs"].includes(file)) return route.abort();
    return route.fulfill({body:source("public/admin/"+file),contentType:file==="index.html"?"text/html":"text/javascript"});
  });
  await page.goto("https://www.davatakibi.com/admin/index.html");
  await page.evaluate(()=>{
    window.chrome.runtime={sendMessage:window.send,getURL:path=>new URL(path,location.href).href};
    document.querySelector("#active-case").add(new Option("Test","test"));
    document.querySelector("#defense-stored").textContent="İddianame ve ekleri: 1.pdf · 2.pdf · 3.pdf · 4.pdf · 5.pdf";
  });
  await page.addScriptTag({content:source("notebook-extension/prompts.js")});
  await page.addScriptTag({content:source("notebook-extension/panel.js")});
  assert.doesNotMatch(await page.locator("body").textContent(),/Belgeler otomatik gönderilmez/);
  await page.fill("#profile-form [name=name]","Test");
  const dir=mkdtempSync(join(tmpdir(),"notebook-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,"Örnek.docx");
  const Zip=createRequire(import.meta.url)("jszip");
  const zip=new Zip();
  zip.file("word/document.xml",'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hayır.</w:t></w:r></w:p></w:body></w:document>');
  zip.file("padding",Buffer.alloc(600000,1));
  const doc=await zip.generateAsync({type:"nodebuffer"});
  writeFileSync(file,doc);
  const extra=join(dir,"İkinci.txt");
  const sample="Hayır. Bu belgeyi ben imzalamadım.";
  writeFileSync(extra,sample);
  await page.setInputFiles("#defense-files",[file,extra]);
  await page.click("#defense-start");
  const confirmations=[];
  page.on("dialog",d=>{ confirmations.push(d.message());return d.accept(); });
  await page.getByText("Yalnızca kaynakları hazırla").click();
  await chat.getByText(/Örnek.docx · İkinci.txt için Upload files/).waitFor({timeout:10000});
  assert.equal(await chat.evaluate(()=>window.uploadSize),undefined);
  await chat.getByRole("button",{name:"Upload files"}).click();
  await page.getByText("7 kaynak hazır ve seçili. Sorgu gönderilmedi.").waitFor({timeout:15000});
  assert.deepEqual(await chat.evaluate(()=>window.batch),[["Örnek.docx",doc.length],["İkinci.txt",Buffer.byteLength(sample)]]);
  assert.equal(await chat.evaluate(()=>window.calls.length),0);
  assert.match(confirmations.shift(),/Sorgu göndermeden/);
  const local=page.getByRole("checkbox",{name:/Alıntıları yerel/});
  assert.equal(await local.isChecked(),false);
  await local.check();
  await page.getByText("NotebookLM’de otomatik çalıştır").click();
  await page.waitForFunction(()=>document.querySelector("#parse-input").value || !document.querySelector("#defense-next").disabled,null,{timeout:24000});
  assert.ok(await page.inputValue("#parse-input"),await page.locator("#defense-steps p").first().textContent());
  await page.waitForFunction(()=>document.querySelector("#parse-input").value.includes("SUÇLAMA 2"),null,{timeout:25000});
  assert.equal(confirmations.length,2);
  assert.doesNotMatch(confirmations[0],/Yalnızca sorgular/);
  const calls=await chat.evaluate(()=>window.calls);
  await page.getByText(/Denetim eksik/).waitFor({timeout:25000});
  assert.equal(await chat.evaluate(()=>window.calls.length),5);
  assert.match(await page.locator("#defense-steps").innerText(),/Birebir: Örnek.docx, İkinci.txt/);
  assert.match(await page.locator("#defense-steps").innerText(),/İtiraz biçimi eksik/);
  assert.doesNotMatch(await page.inputValue("#parse-input"),/belirsiz/);
  assert.match(calls[1],/Eylem 1/);
  assert.match(calls[2],/Eylem 2/);
  assert.equal(await chat.evaluate(()=>window.uploadSize),doc.length);
  assert.equal(await chat.evaluate(()=>window.unexpectedDrop),undefined);
  assert.equal(await chat.evaluate(()=>window.uploads),1);
  assert.deepEqual(await chat.evaluate(()=>Array.from(document.querySelectorAll("input"),i=>i.checked)),[true,true,true,true,true,false,true,true]);
  const original=await page.inputValue("#parse-input");
  await local.uncheck();
  await page.getByText("Metni doğrula",{exact:true}).click();
  await page.getByText(/Denetim eksik/).waitFor({timeout:25000});
  assert.equal(await page.inputValue("#parse-input"),original);
  assert.match(await page.locator("#defense-steps").innerText(),/Tam yerel alıntı kontrolü yapılmadı/);
  assert.doesNotMatch(await page.locator("#defense-steps").innerText(),/Birebir:/);
  const queries=await chat.evaluate(()=>window.calls);
  assert.deepEqual(queries.slice(3,5),queries.slice(5,7));
  assert.equal(await chat.evaluate(()=>window.calls.length),7);
  await page.evaluate(()=>{
    window.revisionCalls=[];
    window.chrome.runtime.sendMessage=async msg=>{
      if(msg.type!=="ask")return window.send(msg);
      window.revisionCalls.push(msg.prompt);
      if(window.revisionCalls.length===1)return {text:'İTİRAZ NO: 1 BÖLÜM: SAVUNMA TÜR: Eksik MEVCUT İFADE: YOK SORUN: İtiraz yok ÖNERİLEN DÜZELTME: Yazılı belge itirazı (Kendisi): "Bu belgeyi ben imzalamadım." KAYNAK: İkinci.txt KAYNAKTAN BİREBİR ALINTI: Bu belgeyi ben imzalamadım.'};
      if(window.revisionCalls.length===2)return {text:"İTİRAZ YOK"};
      return {text:msg.prompt.slice(msg.prompt.indexOf("🚨 SUÇLAMA")).split("\nÖNERİLER:")[0].replace("👥",'Yazılı belge itirazı (Kendisi): "Bu belgeyi ben imzalamadım."\n👥')};
    };
  });
  await page.getByText("Metni doğrula",{exact:true}).click();
  const use=page.getByText("Revize edilmiş metni kullan",{exact:true});
  await use.waitFor({timeout:10000}).catch(async e=>{
    throw Error(e.message+"\n"+(await page.locator("#defense-steps").innerText()).slice(-900));
  });
  assert.equal(await page.inputValue("#parse-input"),original);
  await use.click();
  assert.match(await page.inputValue("#parse-input"),/Bu belgeyi ben imzalamadım/);
  await page.getByText("İlk metne dön",{exact:true}).click();
  assert.equal(await page.inputValue("#parse-input"),original);
  assert.equal(await page.evaluate(()=>window.revisionCalls.length),3);
  // Resume an existing, grouped inventory after a simulated transport error.
  await page.fill("#profile-form [name=name]","Test2");
  await page.fill("#profile-form [name=name]","Test");
  await page.click("#defense-start");
  await page.fill("#parse-input","");
  const raw="👤 SANIK: Test, görevli.\n⚖️ SAVCILIK SUÇLAMALARI:\nSavcılık, Eylem 1, 2.\n🚨 SUÇLAMA 1: Test EYLEM: Eylem 1, 2 TCK: TCK 1\nKONTROL GEREKLİ: Eylem 84 belirsiz.";
  await page.fill("#defense-answer",raw);
  await page.evaluate(()=>{
    window.questions=[];
    let fail=true;
    window.chrome.runtime.sendMessage=async msg=>{
      if(msg.type!=="ask")return window.send(msg);
      if(window.questions.length===1 && fail){fail=false;return {error:"TEST_PAUSE"};}
      window.questions.push(msg.prompt);
      return {text:"KONTROL GEREKLİ: test"};
    };
  });
  await page.click("#defense-next");
  await page.getByText("TEST_PAUSE").waitFor({timeout:5000});
  await page.click("#defense-next");
  await page.getByText(/2 yanıt alındı/).waitFor({timeout:5000});
  const questions=await page.evaluate(()=>window.questions);
  assert.equal(questions.length,2);
  assert.match(questions[0],/EYLEM: Eylem 1\n/);
  assert.match(questions[1],/EYLEM: Eylem 2\n/);
  assert.doesNotMatch(questions.join(""),/Eylem 84/);
  assert.equal(await page.inputValue("#defense-answer"),raw);
  assert.equal(await page.inputValue("#parse-input"),"");
  const prepare=overrides=>chat.evaluate(data=>new Promise(resolve=>window.onRequest({
    type:"prepare",url:location.href,title:document.title,id:crypto.randomUUID(),
    base:["1.pdf"],defenses:["Örnek.docx"],...data
  },{},resolve)),overrides);
  assert.match((await prepare({url:"https://notebook.google.com/notebook/other"})).error,/Defter/);
  assert.match((await prepare({base:["absent.pdf"]})).error,/İddianame/);
  assert.deepEqual(await prepare({id:"reuse"}),{missing:[]});
  await chat.evaluate(()=>sourceBridge.cancel("reuse"));
  await chat.evaluate(()=>window.addSource("Örnek.docx",true));
  assert.match((await prepare({})).error,/Aynı isimde/);
  assert.equal(await chat.evaluate(()=>window.calls.length),7);
});
