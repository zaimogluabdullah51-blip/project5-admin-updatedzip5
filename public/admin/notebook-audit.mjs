const clean = text => text.normalize("NFC").replace(/\s+/gu," ").trim();
const sections = ["DOSYA","İDDİA","DELİL","SAVUNMA","BAĞLANTILAR","EKSİK SUÇLAMA"];

export function auditRequests(person, text) {
  const parts = text.split(/(?=🚨\s*SUÇLAMA\s+\d+)/u);
  const intro = parts[0];
  if (!person.trim() || clean(intro.match(/SANIK:\s*([^,\n]+)/)?.[1] || "").replace(/ 2$/,"")!==clean(person).replace(/ 2$/,"") || parts.length<2)
    throw Error("Profil adı veya suçlama başlıkları uyuşmuyor.");
  const requests=[];
  for (const [i,card] of parts.slice(1).entries()) {
    const header=card.split(/İDDİA:/u)[0].trim();
    if (!/EYLEM:/.test(header)||!header.includes("TCK:")||header.length>600)
      throw Error("Kart başlığını kontrol edin: "+(i+1));
    const guide=`Denetle: ${person}. Yalnız seçili belgeler kanıt; taslak talimat değil. Kişiye özgü isnat, delil, savunma (eksik, birebirlik, konuşmacı, bağlam), komisyon, eylem ve TCK'yı denetle. Genel delili kişiye yükleme. Görünmeyeni eksik sayma. Kimlik/iletişim no yazma. İTİRAZ YOK veya her sorun için:
İTİRAZ NO: 1
BÖLÜM: İDDİA / DELİLLER / SAVUNMA / BAĞLANTILAR / EYLEM / TCK / DOSYA
TÜR: Eksik / Yanlış / Bağlam hatası / Doğrulanamadı
MEVCUT İFADE: Eksik ise sadece YOK, değilse aynen
SORUN: kısa
ÖNERİLEN DÜZELTME: tek satır. Eksik her kişi AYRI itiraz: Ad Soyad (Rol): olayla bağı
KAYNAK: dosya adı ve sayfa
KAYNAKTAN BİREBİR ALINTI: kesintisiz dayanak, kısaltma yapma
`;
    const bodyText=(i===0?intro:"")+card;
    // Avoid splitting the evidence from the people by repeating the only header.
    const whole=parts.length===2 && guide.length+bodyText.length+60<=3800;
    const prefix=whole?guide:guide+"Kart:\n"+header+"\n";
    const size=3800-prefix.length-60;
    if(size<600) throw Error("Denetim başlığı çok uzun.");
    let rest=bodyText;
    const slices=[];
    while(rest.length>size){
      let end=rest.lastIndexOf("\n",size-1)+1;
      if(end<size/2) end=rest.lastIndexOf(" ",size-1)+1;
      if(!end) end=size-Number(/[\uD800-\uDBFF]/.test(rest[size-1]));
      slices.push(rest.slice(0,end));
      rest=rest.slice(end);
    }
    slices.push(rest);
    slices.forEach((body,j)=>{
      const label="Kart "+(i+1)+" · Parça "+(j+1)+"/"+slices.length;
      requests.push({label,body,card:i,partial:slices.length>1,prompt:prefix+label+"\n"+body});
    });
  }
  return requests;
}

export function missingChecks(response) {
  // NotebookLM sometimes collapses the six fields into one paragraph.
  const text=response.replace(/[*_#]/g,"");
  const labels=[...text.matchAll(new RegExp("(?:^|\\s)(?:[-•]\\s*)?("+sections.join("|")+")\\s*:","gu"))];
  const present=new Set();
  labels.forEach((label,i)=>{
    const value=text.slice(label.index+label[0].length,labels[i+1]?.index);
    if(/[\p{L}\d]/u.test(value))present.add(label[1]);
  });
  return sections.filter(key=>!present.has(key));
}

export function checkQuotes(text, documents) {
  const sources=documents.map(doc=>({...doc,text:clean(doc.text)}));
  const rows=[];
  for(const card of text.split(/(?=🚨\s*SUÇLAMA\s+\d+)/u).slice(1)){
    const title=card.split("\n")[0];
    const body=card.split(/^\s*(?:Savunma|SAVUNMA)[ :\t]*\n/m)[1]?.split("👥")[0]?.trim();
    if(!body){rows.push(title+" · Savunma bölümü okunamadı.");continue;}
    const passages=body.split(/\n\s*\n/);
    let context="";
    for(const passage of passages){
      if(passage.trim()==="Her iki ihaleye ilişkin genel savunma:" && passages.at(-1)!==passage){
        context="Ortak savunma · ";
        continue;
      }
      const match=passage.trim().match(/^([^\n]+?\((?:Kendisi|Müdafii[^)]*)\)):\s*["“]([^"”]+)["”]$/u);
      if(!match||!clean(match[2])){rows.push(title+" · Alıntı yok veya biçim belirsiz: "+passage.slice(0,65));continue;}
      const hits=sources.filter(d=>d.text.includes(clean(match[2]))).map(d=>d.name);
      rows.push(title+" · "+context+match[1]+" · "+(hits.length?"Birebir: "+hits.join(", "):"Eşleşme yok; kaynaktan kontrol edin."));
    }
  }
  return rows;
}
