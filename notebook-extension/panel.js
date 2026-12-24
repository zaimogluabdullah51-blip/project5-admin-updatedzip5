(() => {
  const field = id=>document.getElementById("defense-"+id);
  const steps = field("steps");
  if (!steps || location.pathname !== "/admin/index.html") return;
  const notice = steps.parentElement.querySelector(":scope > p");
  if (notice?.textContent.includes("Belgeler otomatik gönderilmez.")) {
    notice.textContent="Eklenti, onayınızla eksik savunmaları NotebookLM’e yükler. Aynı adlı kaynakları yeniden kullanır.";
  }
  const promptBox = field("prompt"), answer = field("answer"), next = field("next");
  const name = document.querySelector("#profile-form [name=name]");
  const active = document.getElementById("active-case");
  const parser = document.getElementById("parse-input");
  const captured = new Map();
  function remember(event) {
    if (!event.isTrusted || field("files").disabled) return;
    const files=Array.from(event.dataTransfer?.files || event.target.files);
    if (files.some(f=>!f.size || !/\.(pdf|docx|txt)$/i.test(f.name))) return;
    for (const file of files) captured.set(file.name,file);
  }
  field("files").addEventListener("change",remember,true);
  field("drop").addEventListener("drop",remember,true);
  const fileNames=()=>Array.from(field("list").querySelectorAll("div button:first-child"),b=>b.textContent);
  new MutationObserver(()=>{
    const names=fileNames();
    for(const key of captured.keys()) if(!names.includes(key)) captured.delete(key);
  }).observe(field("list"),{childList:true});
  const run = document.createElement("button"), status = document.createElement("p");
  run.type="button";
  run.className="btn primary";
  const startLabel="NotebookLM’de otomatik çalıştır";
  run.textContent=startLabel;
  status.setAttribute("role","status");
  const only=document.createElement("button");
  only.type="button";
  only.className="btn";
  only.textContent="Yalnızca kaynakları hazırla";
  const verify=document.createElement("button");
  verify.type="button";
  verify.className="btn";
  verify.textContent="Metni doğrula";
  const localOption=document.createElement("label");
  const localCheck=document.createElement("input");
  localCheck.type="checkbox";
  localCheck.checked=false;
  localOption.append(localCheck," 3. aşama: Alıntıları yerel belgelerle karşılaştır");
  localOption.style.display="block";
  steps.prepend(run,only,verify,localOption,status);
  let job;
  async function send(data) {
    const result = await chrome.runtime.sendMessage(data);
    if (!result || result.error) throw Error(result?.error || "Deftere bağlanılamadı.");
    return result;
  }
  function stop() {
    if (!job) return;
    job.cancelled=true;
    send({...job.book,type:"cancel",id:job.id}).catch(()=>{});
    status.textContent="Durduruldu. Gönderilmiş sorgu defterde kalabilir.";
  }
  for(const [el,type] of [[active,"change"],[name.form,"profile-selected"],[name.form,"reset"]])
    el.addEventListener(type,()=>captured.clear());
  const normalize=s=>s.normalize("NFC").trim();
  async function prepare(task,person,check) {
    const book=task.book;
    const label=field("stored").textContent;
    const base=label.startsWith("İddianame ve ekleri: ") ? label.slice("İddianame ve ekleri: ".length).split(" · ") : [];
    const local=fileNames();
    let defenses=local;
    if(task.resume && !local.length && base.length){
      const {names}=await send({...book,type:"selectedNames"});
      const chosen=names.filter(n=>!base.map(normalize).includes(n));
      const fold=str=>normalize(str).toLocaleLowerCase("tr").replace(/[^\p{L}\d]+/gu," ");
      if(!base.every(n=>names.includes(normalize(n))) || !chosen.length ||
        !chosen.every(n=>(" "+fold(n)+" ").includes(" "+fold(person)+" ")))
        throw Error("Defterde yalnız bu kişinin savunmalarını ve tüm iddianameleri seçin.");
      defenses=chosen;
    }
    if (!base.length || !defenses.length) throw Error("Dava belgelerini kontrol edin ve savunma ekleyin.");
    const snapshot=defenses.map(n=>captured.get(n));
    task.defenses=defenses;
    task.base=base;
    task.verifyFiles=()=>{
      if (field("stored").textContent!==label || JSON.stringify(fileNames())!==JSON.stringify(local) ||
          defenses.some((n,i)=>captured.get(n)!==snapshot[i])) throw Error("Belgeler değişti. İşlem durduruldu.");
    };
    const payload={...book,id:task.id};
    const {missing}=await send({...payload,type:"prepare",base,defenses});
    const upload=defenses.filter(n=>missing.includes(normalize(n)));
    if(task.resume && !task.auditOnly && upload.length) throw Error("Eksik kaynak var. Önce kaynakları hazırlayın.");
    const reuse=defenses.filter(n=>!upload.includes(n));
    if(upload.some(n=>!captured.has(n))) throw Error("Yeni yüklenecek savunmayı panelden kaldırıp yeniden seçin.");
    if(upload.some(n=>captured.get(n).size>150*1024*1024)) throw Error("Dosya başına üst sınır 150 MB.");
    check();
    const message=["Seçilecek iddianameler:",...base];
    if(!task.only)message.push(task.local?"Tüm alıntıları yerel belgelerle kontrol et":"Yalnız itiraz dayanaklarını yerel belgelerle kontrol et",
      "İtirazlarda ilgili iddianame dosyaları panelden okunabilir. Kaynakla eşleşen öneriler için aynı deftere kart başına en fazla bir revizyon sorgusu gönderilecek. Profil kaydedilmez.");
    if(reuse.length) message.push("Aynı adlı mevcut kaynaklar (içeriği kontrol edin):",...reuse);
    if(upload.length) message.push("Google’a yüklenecek dosyalar (deftere erişenler görebilir):",...upload);
    message.push("Diğer kaynakların seçimi kaldırılacak.",task.resume?task.resume:
      task.only?"Sorgu göndermeden kaynakları hazırla?":"Kaynakları hazırla ve ilk sorguyu gönder?");
    if(!confirmBatch(book,person,message.join("\n"))) throw Error("İşlem iptal edildi.");
    let batchBytes=0;
    for(const [index,n] of upload.entries()) {
      const file=captured.get(n);
      batchBytes+=file.size;
      const nextFile=captured.get(upload[index+1]);
      const flush=!nextFile || batchBytes+nextFile.size>150*1024*1024;
      const step=512*1024;
      for(let offset=0;offset<file.size;offset+=step) {
        status.textContent=flush && offset+step>=file.size
          ? "NotebookLM sekmesini kontrol edin. İstenirse bu grup için Upload files / Dosya yükle düğmesine bir kez tıklayın."
          : "Dosya hazırlanıyor: "+n+" · Parça "+(offset/step+1)+"/"+Math.ceil(file.size/step);
        const bytes=new Uint8Array(await file.slice(offset,offset+step).arrayBuffer());
        let binary="";
        for(let i=0;i<bytes.length;i+=8192) binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
        check();
        const result=await send({...payload,type:"part",name:n,mime:file.type,size:file.size,offset,flush,data:btoa(binary)});
        if(result.received!==offset+bytes.length) throw Error("Dosya aktarımı doğrulanamadı.");
      }
      if(flush) batchBytes=0;
    }
    check();
    status.textContent="Kaynak seçimi doğrulanıyor…";
    const result=await send({...payload,type:"select",only:task.only});
    if(result.selected!==base.length+defenses.length) throw Error("Seçili kaynak sayısı uyuşmuyor.");
    return result.selected;
  }
  name.addEventListener("input",stop);
  active.addEventListener("change",stop);
  name.form.addEventListener("profile-selected",stop);
  name.form.addEventListener("reset",stop);
  const confirmBatch = (book,person,list) =>
    confirm(book.title+"\n"+book.url+"\n\n"+person+" · "+active.selectedOptions[0].textContent+
      "\nKaynak seçimini defterde kontrol edin.\n\n"+list);
  const results=document.createElement("section");
  steps.append(results);
  let batch;
  const audit=document.createElement("section");
  steps.append(audit);
  function clearResults(){batch=null;results.replaceChildren();audit.replaceChildren();}
  function invalidateReport(){
    if(audit.childElementCount){
      audit.replaceChildren();
      status.textContent="Metin veya belgeler değişti. Denetimi yenileyin.";
    }
  }
  parser.addEventListener("input",invalidateReport);
  new MutationObserver(invalidateReport).observe(field("list"),{childList:true});
  for(const [el,type] of [[active,"change"],[name.form,"profile-selected"],[name.form,"reset"],[name,"input"]])
    el.addEventListener(type,clearResults);
  function showResult(title,text,target=results){
    const item=document.createElement("details"),summary=document.createElement("summary");
    summary.textContent=title;
    const body=document.createElement("p");
    body.style.whiteSpace="pre-wrap";
    body.textContent=text;
    item.append(summary,body);
    target.append(item);
    return summary;
  }
  async function storedFiles(){
    const key=[active.value,name.form.elements.namedItem("editId")?.value];
    if(!key.every(Boolean))return [];
    return new Promise((resolve,reject)=>{
      const req=indexedDB.open("dcc-defense",1);
      req.onupgradeneeded=()=>req.transaction.abort();
      req.onerror=()=>reject(req.error);
      req.onsuccess=()=>{
        const db=req.result;
        try{
          const get=db.transaction("files").objectStore("files").get(key);
          get.onsuccess=()=>resolve(get.result||[]);
          get.onerror=()=>reject(get.error);
        }finally{db.close();}
      };
    });
  }
  const api=notebookPrompts;
  async function readLocal(file){
    if(/\.txt$/i.test(file.name))return file.text();
    const local=path=>import(chrome.runtime.getURL("local/"+path));
    if(/\.pdf$/i.test(file.name))globalThis.pdfjsWorker??=await local("pdf.worker.min.mjs");
    const {extract}=await local("analysis-text.mjs");
    return (await extract(file)).join(" ");
  }
  async function readIndictment(task,name,check){
    const path="/api/admin/cases/"+encodeURIComponent(active.value)+"/indictment";
    if(!task.info){
      const info=await fetch(path);
      if(!info.ok)throw Error("Belge listesi okunamadı.");
      task.info=await info.json();
    }
    check();
    const doc=task.info.documents.find(d=>normalize(d.name)===normalize(name));
    if(!doc||!task.info.version)throw Error("Belge adı veya sürümü değişti.");
    const res=await fetch(path+"?download=1&document="+encodeURIComponent(doc.id),
      {headers:{"If-Match":task.info.version}});
    if(!res.ok)throw Error("İddianameye erişilemedi.");
    return readLocal(new File([await res.blob()],name));
  }
  function compareDraft(original,revised,changes){
    let expected=original;
    const section=document.createElement("section");
    const button=(label,value)=>{
      const b=document.createElement("button");
      b.type="button";b.className="btn";b.textContent=label;
      b.onclick=()=>{
        if(job||parser.value!==expected)return invalidateReport();
        parser.value=expected=value;
        status.textContent="Metin seçildi. Ayrıştırma ve kayıt yapılmadı.";
      };
      section.append(b);
    };
    showResult("İlk metin",original,section);
    showResult("Önerilen metin",revised,section);
    showResult("Eklenen satırlar · "+changes.length,changes.join("\n\n"),section).parentElement.open=true;
    button("Revize edilmiş metni kullan",revised);
    button("İlk metne dön",original);
    audit.append(section);
  }
  async function verifyDraft(task,person,check,requests){
    const docs=[],issues=[],changes=[],manual=[],seen=new Set();
    const parts=api.cardsOf(parser.value);
    const findings=parts.map(()=>[]);
    const blocked=new Set();
    audit.replaceChildren();
    const report=(title,body)=>{showResult(title,body,audit).parentElement.open=true;};
    const text=parser.value;
    for(const {label,prompt,card,partial} of requests){
      check();
      status.textContent=(task.local?"2/3":"2/2")+" · Kaynak denetimi · "+label;
      try{
        const reply=await send({...task.book,type:"ask",prompt,id:task.id});
        check();
        report(label+" · NotebookLM görüşü",reply.text||"Boş yanıt");
        try{
          const rows=api.objections(reply.text||"");
          if(partial)blocked.add(card+1);
          for(const o of rows){
            const key=JSON.stringify([card,o.section,o.proposal.normalize("NFC").trim()]);
            if(!seen.has(key))findings[card+1].push(o);
            seen.add(key);
          }
        }catch(err){
          blocked.add(card+1);
          issues.push(label+" · "+err.message);
        }
      }catch(err){
        check();
        issues.push("NotebookLM denetimi yarım kaldı: "+err.message);
        return report("Eksik kontroller",status.textContent=issues.join("\n"));
      }
    }
    check();
    const needFiles=task.local||findings.some(list=>list.some(o=>o.section==="SAVUNMA"));
    status.textContent="İtiraz dayanakları kontrol ediliyor…";
    const stored=needFiles?await storedFiles().catch(()=>[]):[];
    for(const filename of needFiles?task.defenses:[]){
      check();
      const file=captured.get(filename)||stored.find(f=>normalize(f.name)===normalize(filename));
      if(!file){issues.push("Yerel belge yok: "+filename);continue;}
      try{
        const body=await readLocal(file);
        if(!body.trim())throw Error("Okunabilir metin yok");
        docs.push({name:filename,text:body});
      }catch(err){issues.push(filename+" okunamadı: "+err.message);}
    }
    check();
    if(task.local){
      const rows=api.checkQuotes(text,docs);
      const hits=rows.filter(row=>row.includes(" · Birebir: ")).length;
      if(!rows.length||hits!==rows.length)issues.push("Doğrulanamayan savunma bölümlerini inceleyin.");
      report("Yerel metin eşleşmesi: "+hits+" / "+rows.length,rows.join("\n\n"));
    }
    const sources=[...docs,...task.base.map(name=>({name}))];
    for(let i=1;i<parts.length;i++){
      const approved=[];
      for(const o of findings[i]){
        check();
        const key="Kart "+i+" · "+o.section+" #"+o.id;
        if(blocked.has(i)){manual.push(key+" · Parçalı veya eksik yanıt");continue;}
        const doc=api.sourceMatch(o,sources);
        if(doc&&doc.text===undefined&&o.type==="Eksik"){
          status.textContent="Dayanak aranıyor: "+doc.name;
          try{doc.text=await readIndictment(task,doc.name,check);}
          catch(err){doc.text="";issues.push(doc.name+": "+err.message);}
          check();
        }
        const reason=api.screen(o,parts[i],docs,doc);
        if(reason)manual.push(key+" · "+reason);
        else if(api.revisionRequest(person,parts[i],[...approved,o]).length>3800)
          manual.push(key+" · Tek sorguya sığmadı.");
        else approved.push(o);
      }
      if(!approved.length)continue;
      check();
      status.textContent="Kart "+i+" · Tek tur revizyon…";
      try{
        const prompt=api.revisionRequest(person,parts[i],approved);
        const reply=await send({...task.book,type:"ask",prompt,id:task.id});
        check();
        const {result,added}=api.reviewedCard(parts[i],reply.text,approved);
        parts[i]=result;
        for(const o of approved){
          if(added.includes(o))changes.push("Kart "+i+" · "+o.section+" · "+o.source+"\n"+o.proposal);
          else manual.push("Kart "+i+" · Revizyonda doğrulanmadı: "+o.proposal);
        }
      }catch(err){check();issues.push("Kart "+i+" revizyonu uygulanmadı: "+err.message);}
    }
    check();
    if(manual.length)report("İnceleme bekleyenler · "+manual.length,manual.join("\n"));
    if(changes.length)compareDraft(text,parts.join(""),changes);
    if(issues.length)report("Eksik kontroller",issues.join("\n"));
    status.textContent=(issues.length?"Denetim eksik. ":"Rapor hazır. ")+seen.size+" itiraz · "+changes.length+" ekleme önerisi · "+manual.length+" inceleme. "+
      (task.local?"":"Tam yerel alıntı kontrolü yapılmadı. ")+"Kaydedilmedi.";
  }
  async function analyze(task,person,book,raw,check){
    const plan=notebookPrompts.actionPlan(person,raw);
    const key=JSON.stringify([book.url,active.value,person,raw,field("stored").textContent,fileNames()]);
    if(batch && batch.key!==key && batch.answers.length)
      throw Error("Liste değişti. Mevcut yanıtları korumak için yeni sekmede başlayın.");
    if(!batch || batch.key!==key){
      clearResults();
      batch={key,answers:[],issues:0};
      showResult("Özgün NotebookLM yanıtı",raw);
      if(plan.review) showResult("İncelemeye ayrıldı",plan.review).parentElement.open=true;
    }
    const current=batch;
    const remaining=plan.items.slice(current.answers.length);
    const confirmation="Sırayla analiz edilecek eylemler: "+remaining.map(i=>i.number).join(", ")+
      (plan.review?"\nGönderilmeyecek: "+plan.review:"")+"\n"+remaining.length+" ayrıntı sorgusu ve ardından tam taslak kartlar halinde aynı deftere denetim ve kart başına en fazla bir revizyon için gönderilsin mi?";
    if(remaining.length){
      if(task.resume){
        task.resume=confirmation;
        await prepare(task,person,check);
      } else if(!confirmBatch(book,person,confirmation)) {
        status.textContent="Liste korundu. Devam etmek için liste düğmesine basın.";
        return;
      }
    }
    for(const item of remaining){
      check();
      const label="Eylem "+item.number;
      status.textContent=label+" · "+(current.answers.length+1)+" / "+plan.items.length+" · Yanıt bekleniyor…";
      const prompt=notebookPrompts.detail(person,item.header)+
        "\nYalnız "+label+" için yanıt ver. Grup başlığı ve sevk maddeleri araştırma ipucudur; bu eyleme özgü bağı belgelerden ayrıca doğrula.";
      const {text}=await send({...book,type:"ask",prompt,id:task.id});
      check();
      if(!text?.trim())throw Error(label+": boş yanıt.");
      current.answers.push(text);
      const result=showResult(label,text);
      try {notebookPrompts.merge(person,[item.header],[text]);}
      catch(err){current.issues++;result.textContent=label+" · İnceleme: "+err.message;}
    }
    if(current.issues){
      status.textContent=current.answers.length+" yanıt alındı. "+current.issues+" yanıt inceleme bekliyor. Taslak otomatik aktarılmadı.";
      return;
    }
    const merged=notebookPrompts.merge(person,plan.items.map(i=>i.header),current.answers);
    const option=active.selectedOptions[0];
    const title=[option.dataset.caseNumber,option.textContent.trim()].filter(Boolean).join(" ");
    parser.value=[title&&"📂 "+title,plan.overview,merged].filter(Boolean).join("\n\n");
    parser.dataset.generated="true";
    task.draft=parser.value;
    await verifyDraft(task,person,check,notebookPrompts.auditRequests(person,task.draft));
  }
  next.addEventListener("click",event=>{
    if(!event.isTrusted || !field("back").hidden || !answer.value.trim() || job)return;
    event.stopImmediatePropagation();
    start(event);
  },true);
  verify.onclick=only.onclick=run.onclick=start;
  async function start(event){
    if (!event.isTrusted) return;
    if (job) return stop();
    const raw=answer.value;
    const auditOnly=event.currentTarget===verify;
    const resume=event.currentTarget!==only && field("back").hidden && !!raw.trim();
    if (!auditOnly && ((!resume && raw.trim()) || parser.value.trim())) {
      status.textContent="Önce mevcut yanıtı veya ayrıştırma metnini kontrol edin. Üzerine yazılmadı.";
      return;
    }
    const person=name.value.trim(), caseId=active.value;
    const task=job={id:crypto.randomUUID(),only:event.currentTarget===only,resume,auditOnly};
    task.draft=auditOnly?parser.value:"";
    task.local=localCheck.checked;
    localCheck.disabled=verify.disabled=only.disabled=true;
    const check=(prompt,expected="")=>{
      task.verifyFiles?.();
      if (task.cancelled || steps.hidden || name.value.trim()!==person || active.value!==caseId ||
        promptBox.value!==prompt || answer.value!==expected || parser.value!==task.draft)
        throw Error("Form değişti veya durduruldu. Gönderilmiş sorguları defterde kontrol edin.");
    };
    run.textContent="Durdur";
    field("back").disabled=true;
    answer.readOnly=true;
    next.disabled=true;
    status.textContent="Defter kontrol ediliyor…";
    try {
      const book=task.book=await send({type:"identify"});
      const firstPrompt=promptBox.value;
      if(auditOnly){
        const requests=notebookPrompts.auditRequests(person,task.draft);
        task.resume="Tam paylaşım metni "+requests.length+" denetim sorgusuyla bu deftere gönderilsin mi?";
        const guard=()=>check(firstPrompt,raw);
        await prepare(task,person,guard);
        await verifyDraft(task,person,guard,requests);
        return;
      }
      if(resume){
        if(!firstPrompt.startsWith("Hedef kişi: "+person+"."))throw Error("Kişi eşleşmedi.");
        await analyze(task,person,book,raw,()=>check(firstPrompt,raw));
        return;
      }
      const count=await prepare(task,person,()=>check(firstPrompt));
      check(firstPrompt);
      if(task.only) {
        status.textContent=count+" kaynak hazır ve seçili. Sorgu gönderilmedi.";
        return;
      }
      let approved=0;
      while (true) {
        const prompt=promptBox.value;
        check(prompt);
        if (!prompt.startsWith("Hedef kişi: "+person+".")) throw Error("Kişi eşleşmedi.");
        const initial=field("back").hidden;
        if (!initial && !approved && !confirmBatch(book,person,
          field("stage").textContent+"\nKalan suçlamalar ve ardından tam taslak denetim için gönderilsin mi?")) {
          status.textContent="Beklemede.";
          return;
        }
        check(prompt);
        if (!initial && !approved) {
          const sequence = field("stage").textContent.match(/Suçlama (\d+) \/ (\d+)/);
          if (!sequence) throw Error("Sorgu sırası doğrulanamadı.");
          approved=Number(sequence[2])-Number(sequence[1])+1;
        }
        status.textContent=field("stage").textContent+" · Yanıt bekleniyor…";
        const crossCheck="\nÖnce seçili savunmalardaki eylem numaralarını da çıkar ve iddianameyle karşılaştır. Savunmada geçen ancak iddianamede kişiye açıkça yöneltildiğini doğrulayamadığın eylemler varsa suçlama üretme. KONTROL GEREKLİ yazıp numaraları ve kaynaklarını belirt. TCK tahmin etme.";
        const {text}=await send({...book,type:"ask",prompt:initial ? prompt+crossCheck : prompt,id:task.id});
        check(prompt);
        answer.value=text;
        if(initial && /^🚨/m.test(text)){
          await analyze(task,person,book,text,()=>check(prompt,text));
          return;
        }
        if (/kontrol gerekli/i.test(text.toLocaleLowerCase("tr"))) {
          status.textContent="Kaynak kontrolü gerekli. Otomatik aktarım durdu.";
          return;
        }
        if (!initial && approved>0) approved--;
        next.disabled=false;
        next.click();
        next.disabled=true;
        if (parser.value.trim()) {
          task.draft=parser.value;
          const lastPrompt=promptBox.value,lastAnswer=answer.value;
          await verifyDraft(task,person,()=>check(lastPrompt,lastAnswer),notebookPrompts.auditRequests(person,task.draft));
          return;
        }
        if (promptBox.value===prompt || answer.value.trim()) {
          status.textContent="Yanıtı kontrol edin. Otomasyon durdu.";
          return;
        }
        if (!initial && !approved) return;
      }
    } catch(error) { status.textContent=error.message; }
    finally {
      if(task.book) send({...task.book,type:"cancel",id:task.id}).catch(()=>{});
      job=null;
      localCheck.disabled=verify.disabled=only.disabled=false;
      run.textContent=startLabel;
      field("back").disabled=next.disabled=answer.readOnly=false;
    }
  };
})();
