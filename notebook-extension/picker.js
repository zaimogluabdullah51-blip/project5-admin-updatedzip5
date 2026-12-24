// Google may open a detached input after the button handler returns.
// Keep the bridge active only for one upload gesture; never handle file data here.
(() => {
  let busy=false;
  document.addEventListener("davatakibi-open-picker",event=>{
    const button=event.target;
    const dialog=button.closest("add-sources-dialog");
    if(busy || !dialog || !button.matches('button,[role=button],label') ||
       !/upload\s+files?|dosya(?:ları)?\s+yükle/i.test([button.innerText,button.title,button.getAttribute("aria-label")].join(" "))) return;
    busy=true;
    const inputs=new Set();
    const restore=[];
    let timer;
    function complete(cancelled=false) {
      clearTimeout(timer);
      for(const undo of restore.reverse()) undo();
      busy=false;
      const [input]=inputs;
      button.dispatchEvent(new MouseEvent("davatakibi-picker-ready",{
        detail:cancelled?-1:inputs.size,relatedTarget:!cancelled&&inputs.size===1?input:null
      }));
    }
    function remember(field){
      inputs.add(field);
      clearTimeout(timer);
      timer=setTimeout(complete,0);
    }
    const capture=e=>{
      const field=e.composedPath()[0];
      if(field instanceof HTMLInputElement && field.type==="file"){
        e.preventDefault();
        remember(field);
      }
    };
    const interrupt=e=>{if(e.isTrusted)complete(true);};
    for(const [type,fn] of [["click",capture],["pointerdown",interrupt],["keydown",interrupt],["pagehide",interrupt]]){
      window.addEventListener(type,fn,true);
      restore.push(()=>window.removeEventListener(type,fn,true));
    }
    try {
      const proto=HTMLInputElement.prototype;
      for(const key of ["click","showPicker","dispatchEvent"]){
        const original=proto[key];
        if(typeof original!=="function") continue;
        const descriptor=Object.getOwnPropertyDescriptor(proto,key);
        Object.defineProperty(proto,key,{configurable:true,writable:true,value:function(...args){
          if(this.type!=="file" || !dialog.isConnected || (key==="dispatchEvent"&&args[0]?.type!=="click"))
            return original.apply(this,args);
          remember(this);
        }});
        restore.push(()=>descriptor?Object.defineProperty(proto,key,descriptor):delete proto[key]);
      }
      timer=setTimeout(complete,2000);
      if(event.detail!=="gesture") button.click();
    } catch {complete(true);}
  },true);
})();
