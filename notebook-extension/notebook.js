(() => {
  let pending;
  const visible = el => el.getClientRects().length > 0;
  const responses = () => [...document.querySelectorAll(
    ".to-user-container .message-text-content, .to-user-container .response-content, [data-message-author-role=assistant] .markdown"
  )].filter(visible);
  function read(node) {
    const paragraphs=[...node.querySelectorAll(".paragraph")];
    return (paragraphs.length ? paragraphs : [node]).map(p=>{
      const copy=p.cloneNode(true);
      copy.querySelectorAll("button, sup, .citation-marker, [aria-hidden=true]").forEach(el=>el.remove());
      copy.querySelectorAll("br").forEach(el=>el.replaceWith("\n"));
      return copy.textContent.trim();
    }).join("\n\n").trim().replace(/\n{3,}/g,"\n\n");
  }
  const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
  async function ask(msg) {
    if (pending) throw Error("Defterde başka bir sorgu sürüyor.");
    const inputs = [...document.querySelectorAll('textarea[aria-label="Query box"], chat-panel textarea')].filter(el=>visible(el) && !el.disabled);
    if (inputs.length !== 1 || inputs[0].value.trim()) throw Error("Sohbet alanını açıp boş bırakın.");
    const input = inputs[0];
    const before = responses();
    const check = () => {
      sourceBridge.guard(msg.id);
      if (pending.cancelled || location.origin+location.pathname !== msg.url)
        throw Error("Defter değişti veya işlem durduruldu.");
    };
    pending = {id:msg.id};
    try {
      check();
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,msg.prompt);
      input.dispatchEvent(new Event("input",{bubbles:true}));
      // Background tabs may take several seconds to enable the chat submit button.
      const readyBy = Date.now()+15000;
      let submit;
      while (Date.now()<readyBy) {
        await sleep(400);
        check();
        if (!input.isConnected || input.disabled || input.value !== msg.prompt)
          throw Error("Sorgu değişti. Tekrar göndermeden önce defteri kontrol edin.");
        const buttons = [...document.querySelectorAll("button")].filter(b=>visible(b) && !b.disabled &&
          b.getAttribute("aria-disabled") !== "true" &&
          (/^(send|submit|gönder)( message| question| prompt)?$/i.test(b.getAttribute("aria-label")||"") ||
           b.matches("button.submit-button") || /^(send|arrow_forward)$/.test(b.querySelector("mat-icon")?.textContent.trim())));
        if (buttons.length > 1) break;
        if (buttons.length === 1) { submit = buttons[0]; break; }
      }
      if (!submit) throw Error("Gönder düğmesi doğrulanamadı. Sorguyu elle kontrol edin.");
      submit.click();
      let last = "", since = 0;
      const deadline = Date.now()+300000;
      while (Date.now()<deadline) {
        await sleep(750);
        check();
        const added = responses().filter(node=>!before.includes(node));
        if (added.length > 1) throw Error("Birden fazla yeni yanıt görüldü. Defteri kontrol edin.");
        if (!added.length) continue;
        const text = read(added[0]);
        if (!text || last !== text) { last=text; since=Date.now(); continue; }
        const container = added[0].closest(".to-user-container,chat-message,[data-message-author-role]");
        const done = [...container.querySelectorAll("button")].some(b=>
          /copy|kopyala|content_copy/i.test([b.title,b.getAttribute("aria-label"),b.textContent].join(" ")));
        if (done && !input.value.trim() && Date.now()-since>=2000) return {text};
      }
      throw Error("Yanıtın tamamlandığı doğrulanamadı. Tekrar göndermeden önce sohbeti kontrol edin.");
    } finally { pending = null; }
  }
  chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
    if (msg.type==="identify") {
      reply({url:location.origin+location.pathname,title:document.title});
    } else if (msg.type==="selectedNames") {
      reply({names:sourceBridge.selectedNames()});
    } else if (msg.type==="cancel") {
      sourceBridge.cancel(msg.id);
      if (pending?.id===msg.id) pending.cancelled=true;
      reply({});
    } else if (["prepare","part","select"].includes(msg.type)) {
      sourceBridge.handle(msg).then(reply,error=>reply({error:error.message}));
      return true;
    } else if (msg.type==="ask") {
      ask(msg).then(reply,error=>reply({error:error.message}));
      return true;
    }
  });
})();
