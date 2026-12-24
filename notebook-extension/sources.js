const sourceBridge = (() => {
  const norm = s=>s.normalize("NFC").trim();
  const sleep = ms=>new Promise(resolve=>setTimeout(resolve,ms));
  let state;
  const fieldSelector='input[type=file]:not(:disabled):not([webkitdirectory])';
  function uploadButtons(dialog) {
    return [...dialog.querySelectorAll('button,[role=button],label')].filter(b=>
      !b.disabled && b.getClientRects().length &&
      [b.getAttribute("aria-label"),b.innerText,b.title].some(t=>
        /upload\s+files?|dosya(?:ları)?\s+yükle/i.test(t||"")));
  }
  function pick(button,gesture=false) {
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        button.removeEventListener("davatakibi-picker-ready",receive);
        reject(Error("Eklenti yanıt vermedi. Defter sekmesini yenileyin."));
      },4000);
      function receive(e){
        clearTimeout(timer);
        if(e.detail<0) return reject(Error("Dosya seçimi kesildi."));
        if(e.detail>1) return reject(Error("Birden fazla dosya alanı açıldı."));
        if(!e.relatedTarget && (gesture||e.detail))return reject(Error("Google dosya seçicisini açmadı. Defter sekmesini yenileyin."));
        resolve(e.relatedTarget);
      }
      button.addEventListener("davatakibi-picker-ready",receive,{once:true});
      button.dispatchEvent(new CustomEvent("davatakibi-open-picker",{bubbles:true,detail:gesture?"gesture":"auto"}));
    });
  }
  function manual(button,dialog,label,check) {
    const notice=document.createElement("p");
    notice.setAttribute("role","status");
    notice.textContent="DavaTakibi: "+label+" için Upload files / Dosya yükle düğmesine bir kez tıklayın.";
    dialog.prepend(notice);
    return new Promise((resolve,reject)=>{
      const expires=Date.now()+90000;
      function cleanup(){
        clearInterval(timer);
        notice.remove();
        window.removeEventListener("pointerdown",start,true);
      }
      function valid(){
        try{
          check();
          if(!button.isConnected || Date.now()>expires) throw Error("Dosya seçimi zaman aşımına uğradı veya pencere kapandı.");
          return true;
        }catch(err){cleanup();reject(err);return false;}
      }
      function start(e){
        if(!e.isTrusted || e.button!==0 || !e.composedPath().includes(button) || !valid()) return;
        // Removing the notice on pointerdown moves the button before mouseup.
        window.removeEventListener("pointerdown",start,true);
        pick(button,true).then(resolve,reject).finally(cleanup);
      }
      const timer=setInterval(valid,500);
      window.addEventListener("pointerdown",start,true);
    });
  }
  async function resolveField(dialog,label,check) {
    const direct=dialog.querySelectorAll(fieldSelector);
    if(direct.length>1) throw Error("Birden fazla dosya alanı var.");
    let input=direct[0];
    if(!input) {
      const buttons=uploadButtons(dialog);
      if(buttons.length!==1) throw Error("Yükleme düğmesi sayısı: "+buttons.length);
      const [button]=buttons;
      input=await pick(button);
      check();
      if(!input){
        const added=dialog.querySelectorAll(fieldSelector);
        if(added.length>1) throw Error("Birden fazla dosya alanı var.");
        input=added[0] || await manual(button,dialog,label,check);
      }
    }
    check();
    if(!(input instanceof HTMLInputElement) || !input.matches(fieldSelector) || input.files.length ||
       input.ownerDocument!==document || (input.form && new URL(input.form.action).origin!==location.origin))
      throw Error("Google geçerli ve boş bir dosya alanı açmadı.");
    return input;
  }

  // This preflight never constructs a File or sends a change event.
  new MutationObserver(()=>{
    const dialog=document.querySelector("add-sources-dialog");
    if(!dialog || (state&&!state.done) || dialog.querySelector("[data-dt-check]")) return;
    const check=document.createElement("button");
    check.type="button";
    check.dataset.dtCheck="";
    check.textContent="DavaTakibi: Dosya alanını sına";
    check.onclick=async e=>{
      e.stopPropagation();
      check.disabled=true;
      try {
        const field=await resolveField(dialog,"boş alan testi",()=>{if(state&&!state.done)throw Error("Aktarım sürüyor.");});
        check.textContent="Dosya alanı hazır: "+(field.multiple?"çoklu seçim":"tek dosya");
      } catch(err) {check.textContent="DavaTakibi: "+err.message;}
      finally {check.disabled=false;}
    };
    dialog.prepend(check);
  }).observe(document.documentElement,{childList:true,subtree:true});
  function verify(s) {
    if (!s || s!==state) throw Error("Aktarım oturumu sona erdi. Panelden yeniden başlatın.");
    if (location.origin+location.pathname!==s.url)
      throw Error("Defter adresi değişti. Doğru defteri eklentiden yeniden seçin.");
  }
  class PendingSourceRow extends Error {}
  async function until(s,fn,error) {
    const end=Date.now()+90000;
    do {
      verify(s);
      try {
        const result=fn();
        if (result) return result;
      } catch (err) {
        // NotebookLM can render the row before its checkbox. Never skip a row.
        if (!(err instanceof PendingSourceRow)) throw err;
      }
      await sleep(350);
    } while(Date.now()<end);
    throw Error(error);
  }
  function rows() {
    return [...document.querySelectorAll('[data-testid="source-item"]')].map(row=>{
      const input=row.querySelector('input[type=checkbox]');
      const name=row.querySelector('button[aria-label]')?.getAttribute("aria-label");
      if (!input || !name) throw new PendingSourceRow("Kaynak satırı okunamadı.");
      return {input,name:norm(name),ready:!input.disabled && row.dataset.error!=="true" &&
        !row.querySelector('[role=progressbar],mat-spinner')};
    });
  }
  function matches(name) {
    const found=rows().filter(row=>row.name===name);
    if(found.length>1) throw Error("Aynı isimde birden fazla kaynak var: "+name);
    return found[0];
  }
  function tab(re) {
    return [...document.querySelectorAll('[role=tab]')].find(el=>re.test(el.textContent.trim()));
  }
  function exact(s) {
    const checked=rows().filter(row=>row.input.checked);
    return checked.length===s.names.length && s.names.every(name=>{
      const r=matches(name);
      return r?.ready && r.input.checked;
    });
  }
  function guard(id) {
    verify(state);
    if(state.id!==id || !state.done || !exact(state)) throw Error("Kaynak seçimi değişti. Sorgu durduruldu.");
  }
  async function handle(msg) {
    if(msg.type==="prepare") {
      if(state && !state.done && Date.now()-state.started<180000 && state.id!==msg.id)
        throw Error("Başka bir aktarım sürüyor.");
      const names=[...msg.base,...msg.defenses].map(norm);
      if(!msg.base.length || !msg.defenses.length || names.length!==new Set(names).size)
        throw Error("Eksik veya tekrarlı kaynak adı.");
      const s=state={id:msg.id,url:msg.url,names,started:Date.now(),queue:[],batch:[],batchBytes:0};
      verify(s);
      tab(/^(Sources|Kaynaklar)$/i)?.click();
      await until(s,()=>rows().length,"Kaynaklar yüklenemedi.");
      for(const name of msg.base.map(norm)) if(!matches(name)?.ready)
        throw Error("İddianame eksik veya hazır değil: "+name);
      s.queue=msg.defenses.map(norm).filter(name=>!matches(name));
      return {missing:s.queue.slice()};
    }
    const s=state;
    verify(s);
    if(s.id!==msg.id || s.done) throw Error("Aktarım yeniden başlatılmalı.");
    s.started=Date.now();
    if(msg.type==="part") {
      const name=norm(msg.name);
      if(s.queue[s.batch.length]!==name || matches(name) || !/\.(pdf|docx|txt)$/i.test(name))
        throw Error("Dosya adı veya sırası değişti.");
      const file=s.file??={parts:[],offset:0,size:msg.size};
      if(msg.offset!==file.offset || msg.size!==file.size || !Number.isSafeInteger(msg.size) ||
         msg.size<=0 || s.batchBytes+msg.size>150*1024*1024) throw Error("Geçersiz dosya boyutu veya sıra.");
      const bytes=Uint8Array.from(atob(msg.data),c=>c.charCodeAt(0));
      file.parts.push(bytes);
      file.offset+=bytes.length;
      if(file.offset<msg.size) return {received:file.offset};
      if(file.offset!==msg.size || !file.offset) throw Error("Dosya tamamlanamadı.");
      const mime=msg.mime || {docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",pdf:"application/pdf",txt:"text/plain"}[name.split(".").pop().toLowerCase()];
      s.batch.push(new File(file.parts,msg.name,{type:mime}));
      file.parts=[];
      s.file=null;
      s.batchBytes+=msg.size;
      if(msg.flush===false && s.batch.length<s.queue.length) return {received:msg.size};
      const names=s.queue.slice(0,s.batch.length);
      const label=names.join(" · ");
      if(names.some(matches)) throw Error("Kaynak listesi değişti. İşlemi yeniden başlatın.");
      const btn=document.querySelector('button[aria-label="Add source"],button[aria-label="Kaynak ekle"]');
      if(!btn || btn.disabled) throw Error("Kaynak ekleme düğmesi bulunamadı.");
      btn.click();
      const dialog=await until(s,()=>{
        const el=document.querySelector("add-sources-dialog");
        return el?.querySelector('input[type=file], button') && el;
      },"Yükleme alanı bulunamadı.");
      // Allow the dialog to finish mounting before opening its picker.
      await sleep(1200);
      verify(s);
      if (!dialog.isConnected) throw Error("Yükleme penceresi kapandı. Dosya gönderilmedi.");
      let input;
      try { input=await resolveField(dialog,label,()=>verify(s)); }
      catch(err) { throw Error("NotebookLM: "+err.message+" Gönderilmedi: "+label); }
      verify(s);
      if(names.some(matches) || !dialog.isConnected) throw Error("Kaynak veya pencere değişti. Dosya gönderilmedi.");
      if(names.length>1 && !input.multiple) throw Error("Google yalnızca tek dosya kabul ediyor. Grup gönderilmedi.");
      const dataTransfer=new DataTransfer();
      for(const item of s.batch) dataTransfer.items.add(item);
      const method="dosya seçimi";
      input.files=dataTransfer.files;
      if(input.files.length!==names.length) throw Error("Dosya grubu eksik. Gönderilmedi.");
      input.dispatchEvent(new Event("input",{bubbles:true}));
      input.dispatchEvent(new Event("change",{bubbles:true}));
      let reopened=false;
      await until(s,()=>{
        const alert=document.querySelector('[role="alert"],mat-snack-bar-container');
        const error=alert?.innerText?.trim();
        if(error && /failed|error|unsupported|couldn.t upload|yüklenemedi|hata/i.test(error))
          throw Error("NotebookLM ("+method+"): "+error.slice(0,220));
        if(dialog.isConnected && dialog.getClientRects().length) return false;
        const sources=tab(/^(Sources|Kaynaklar)$/i);
        if(!reopened && sources?.getAttribute("aria-selected")==="false") {
          reopened=true;
          sources.click();
          return false;
        }
        return names.every(n=>matches(n)?.ready);
      },"NotebookLM: Grubun tamamı doğrulanamadı. Kaynakları kontrol edin: "+label);
      s.queue.splice(0,names.length);
      s.batch=[];
      s.batchBytes=0;
      return {received:msg.size};
    }
    if(msg.type!=="select" || s.queue.length) throw Error("Kaynak aktarımı eksik.");
    await until(s,()=>s.names.every(n=>matches(n)?.ready),"Kaynaklar hazır değil.");
    for(const row of rows()) {
      verify(s);
      const wanted=s.names.includes(row.name);
      const input=matches(row.name).input;
      if(input.checked!==wanted) {
        input.click();
        await until(s,()=>matches(row.name)?.input.checked===wanted,"Kaynak seçilemedi: "+row.name);
      }
    }
    if(!exact(s)) throw Error("Seçili kaynaklar onaylanan listeyle uyuşmuyor.");
    if(!msg.only) {
      tab(/^(Chat|Sohbet)$/i)?.click();
      await until(s,()=>[...document.querySelectorAll("textarea")].some(el=>el.getClientRects().length && !el.disabled),"Sohbet açılamadı.");
    }
    s.done=true;
    guard(s.id);
    return {selected:s.names.length};
  }
  function cancel(id){if(state?.id===id) state=null;}
  function selectedNames(){
    return rows().filter(row=>row.ready&&row.input.checked).map(row=>row.name);
  }
  return {guard,cancel,selectedNames,async handle(msg){
    try { return await handle(msg); }
    catch(error) { cancel(msg.id); throw error; }
  }};
})();
