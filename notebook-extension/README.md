# DavaTakibi · NotebookLM 0.4.1

Mevcut profil için “Metni doğrula” tam paylaşım metnini kartlar halinde denetler. İtirazların kaynak alıntıları ilgili yerel savunma veya panelden okunan iddianameyle karşılaştırılır. Yalnız uygun eksikler için aynı deftere kart başına en fazla bir ek revizyon sorusu gider. Birebir eşleşme, bağlam veya konuşmacı doğruluğunu garanti etmez.

İlk ve revize metni karşılaştırın. “Revize edilmiş metni kullan” yalnızca ayrıştırma alanını değiştirir. “İlk metne dön” ilk metni geri getirir. Elle değişiklik yaptıysanız yeniden denetleyin. Rapor sekme belleğindedir; işlem otomatik kaydetmez veya yayımlamaz.

Varsayılan iki aşama: profil üretimi ve NotebookLM kaynak denetimi. İsteğe bağlı üçüncü aşama için başlatmadan önce “Alıntıları yerel belgelerle karşılaştır” kutusunu işaretleyin. Bu seçim aynı sekmede korunur; Google'a ek sorgu göndermez. Seçim değişikliği sonraki çalıştırmaya uygulanır.

1. ZIP kullanıyorsanız klasöre çıkarın. Chrome'da chrome://extensions açın, Geliştirici modu > Paketlenmemiş öğe yükle ile manifest.json içeren klasörü seçin.
2. Aynı Chrome profilinde NotebookLM ve https://www.davatakibi.com/admin/index.html sekmelerini yenileyin. İlgili defteri açın, eklenti simgesine tıklayın ve OK işaretini kontrol edin. İki sekmeyi açık bırakın.
3. Profiller bölümünde davayı ve kişiyi belirleyin. Savunma ekle alanında dosyayı seçin veya bırakın. İddianameler önceden defterde aynı dosya adlarıyla bulunmalı.
4. Suçlama listesi sorgusunu hazırlayın. NotebookLM’de otomatik çalıştır seçeneğine basın. Defteri, kişiyi, yükleme ve kaynak listesini onaylamadan önce kontrol edin. Eksik savunmalar Google'a gider ve defterde kalır. Deftere erişimi olan kişiler bunları görebilir.
5. Yeni kaynaklar için defter sekmesine geçin. Eksik belgeler, belleği sınırlamak için toplam en fazla 150 MB’lık gruplara ayrılır. Otomatik seçim mümkün değilse DavaTakibi uyarısındaki dosya adlarını kontrol edip 90 saniye içinde Google’ın **Upload files / Dosya yükle** düğmesine grup başına bir kez tıklayın. Sistem dosya penceresi açılırsa iptal edin; başka dosya seçmeyin. Grubun tüm kaynakları doğrulanmadan sorgu başlamaz.
6. Listeyi inceleyin. Uygunsa ayrıntı sorgularını onaylayın. Yapıştır ve Ayrıştır alanındaki çıktıyı, alıntıları ve konuşmacıları kaynaklarla karşılaştırmadan yayımlamayın.

Defterde **Kaynak ekle → DavaTakibi: Dosya alanını sına** yalnızca seçiciyi kontrol eder, belge göndermez. Paneldeki **Yalnızca kaynakları hazırla** ise onaylanan eksik belgeleri yükler ama sorgu göndermez.

Eşleştirme dosya adına dayanır, içerik kontrolü yapılmaz. Farklı sürümlere farklı ad verin. Diğer kaynaklar silinmez, seçimden çıkarılır. Google arayüzü değişirse otomasyon durabilir. Kesintiden sonra yeniden denemeden önce defterdeki kaynakları kontrol edin.

**Listeyi kontrol et ve devam et** mevcut ilk yanıtı korur. Gruplu numaralar ayrı ayrı sorgulanır. Sondaki bağımsız, tek eylemli KONTROL GEREKLİ notları ayrı gösterilir; listeyle çelişki varsa işlem durur. Sorgu onayında defteri, kişi adını, belgeleri ve eylem numaralarını kontrol edin. Yeni belge seçilmemişse yalnızca defterde seçili iddianameler ile adında hedef kişi bulunan seçili kaynaklar kullanılabilir. Yanıtlar sekmede tutulur. Bağlantı hatasında aynı sekmede aynı listeyle devam edilebilir; yanıtı alınamayan son sorgu deftere ulaşmış olabilir. Sekmeyi yenilemeyin.

Otomatik üretimden sonra aynı deftere taslağın tamamı kartlar halinde denetim için gönderilir. Mevcut metinde NotebookLM adımlarını açıp **Metni doğrula** seçin. Her sorgu yalnızca ilgili parçayı ve kart başlıklarını görür. Uzun kartlarda parçaları birlikte inceleyin. Rapor sekmede kalır, metni değiştirmez ve yayımlamaz.

Yerel alıntı kontrolü için savunmaları panelde tutun. Yalnız Google'daki dosyalar, taranmış görüntüler veya okunamayan belgeler metin eşleşmesini doğrulamaz. NFC ve boşluklar dışında metin değiştirilmez. Birebir eşleşme konuşmacıyı, bağlamı veya kapsamı kanıtlamaz.

Paketlemeden önce depo kökünde: `node scripts/build-notebook-extension.mjs`.
