const admin = "https://www.davatakibi.com/admin/index.html";
const book = /^https:\/\/notebook(?:lm)?\.google\.com\/(?:u\/\d+\/)?notebook\/([\w-]+)/;
chrome.action.onClicked.addListener(async tab => {
  const info = await chrome.tabs.sendMessage(tab.id,{type:"identify"}).catch(()=>null);
  if (!info?.url?.match(book)) {
    await chrome.action.setBadgeText({tabId:tab.id,text:"?"});
    return;
  }
  const {selected} = await chrome.storage.session.get("selected");
  if (selected) await chrome.action.setBadgeText({tabId:selected.id,text:""}).catch(()=>{});
  await chrome.storage.session.set({selected:{id:tab.id,url:info.url,title:info.title}});
  await chrome.action.setBadgeText({tabId:tab.id,text:"OK"});
});

chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if (sender.url?.split(/[?#]/)[0] !== admin || sender.frameId !== 0) return;
  (async()=>{
    const {selected} = await chrome.storage.session.get("selected");
    if (!selected) throw Error("NotebookLM defterini açıp eklenti simgesine tıklayın.");
    const send = data => chrome.tabs.sendMessage(selected.id,data,{frameId:0});
    const info = await send({type:"identify"});
    if (selected.url !== info?.url)
      throw Error("Defter değişti. Defteri yeniden seçin.");
    if (msg.type === "identify") return info;
    if (msg.url !== selected.url) throw Error("Defter değişti.");
    return send(msg);
  })().then(reply,error=>reply({error:error.message}));
  return true;
});
