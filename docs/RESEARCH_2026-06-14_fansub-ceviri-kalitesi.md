# Araştırma: AI altyazı çevirisini insan-fansub kalitesine çıkarmak

**Tarih:** 2026-06-14 · **Metod:** deep-research (7/8 mercek, ~976K token) · **Ham çıktı:** tasks/wu37plwzu.output

## Durum özeti
Submarine'in iki-geçişli rafinesi MEVCUT ama 'kör cila': common.js:192-204 + USER_PROMPT:61-62'de rafine geçişi yalnızca taslağı görüp 'daha doğal yap' diyor — KAYNAĞI görmüyor, hata-tespiti (MQM) yapmıyor, taslağı 'zayıf' diye etiketlemiyor. Araştırmanın en güçlü, en tutarlı bulgusu tam burada: kör 'iyileştir' mütevazı kazanç verir; kaynağı çapaya alıp önce hata-tipi tespit ettiren rafine ise translationese'i %43→%25 düşürür ve self-bias'ı kırar. İkinci büyük fark: AniList meta (#71) zaten çekiliyor ama glossary'de yalnızca özel isim tutuluyor — karakter-sesi/tür/atmosfer bağlamı ve few-shot gerçek-fansub örneği hiç kullanılmıyor; 'AI tüm karakterleri aynı tonda konuşturuyor' şikayetinin kökü bu.

## Öncelikli reçete

### [1] Rafine geçişine KAYNAĞI çapa olarak ver + taslağı 'zayıf' etiketle (RefineContrast)  — impact: yüksek, effort: küçük
**Neden:** En yüksek impact/effort. Mevcut rafine (common.js:192-204, USER_PROMPT:61) taslağı KÖR görüyor; kaynak yokken model 'paraphrase' moduna düşüp anlam kayması (semantic drift) yapıyor — RefineContrast bunun TÜM metriklerde dibe vurduğunu kanıtladı. Kaynağı çapa yapmak + taslağı 'zayıf/devrik taslak' diye işaretlemek 4 dil çiftinin hepsinde düz refine'ı geçti. Sıfıra yakın efor, doğrudan 'AI kokusu' şikayetine vuruyor.
**Nasıl:** index.js'de refine çağrısına orijinal kaynak satırları da geç (şu an sadece TR taslak gidiyor: refineMode + draft). common.js:192-204 refine sistem promptunu güncelle: 'Aşağıda ZAYIF ve devrik bir makine taslağı + ORİJİNAL KAYNAK satırlar var. Taslağı kopyalama; kaynaktan, doğal Türkçe fansub kalitesinde yeniden yaz.' USER_PROMPT'a [N] KAYNAK / [N] TASLAK çift-blok ekle, çıktı parite kuralı aynı kalsın. PROMPT_V='p3' yap (cache-bust).
**Kaynak:** https://aclanthology.org/2024.eamt-1.17/ , https://aclanthology.org/2025.acl-long.630/

### [2] Genel 'daha doğal yap' yerine SPESİFİK devrik-yasağı + fansub-taklit talimatı yaz  — impact: yüksek, effort: küçük
**Neden:** Tüm 4 mercek hemfikir: 'doğal çevir/iyileştir' demek translationese'i azaltmıyor, bazen artırıyor. Lost in Literalism rafine ile %43→%25 düşüşü SADECE spesifik dilsel talimatla aldı. Submarine'in refine promptu (common.js:197 'Devrik... düzelt. Akıcı oksun') genel tarafta. Somutlaştırmak ~0 efor, doğrudan kokuyu hedefler.
**Nasıl:** common.js:192-204 refine promptuna ekle: 'Hedef: animecix/HollySubs gibi Türk fansub editörünün yazdığı satır. YASAK: İngilizce/Japonca kelime sırası taklidi, resmi/bürokratik sözlük, yüklem-dışı biten cümle. Türk izleyici nasıl konuşursa öyle: kısa, akıcı, karakter sesli. Her satırı zihinde sesli oku — bu cümle bu karakterin ağzından çıkar mı?' Mevcut devrikScore (common.js:77) zaten bu geçişin işe yarayıp yaramadığını gözlemliyor; before/after metrikle doğrula.
**Kaynak:** https://aclanthology.org/2025.acl-long.630/ , https://pmc.ncbi.nlm.nih.gov/articles/PMC12286245/

### [3] Taslak vs Rafine hedeflerini AYIR: taslak=anlam doğruluğu, rafine=YALNIZCA akıcılık (anlam değiştirme YASAK)  — impact: yüksek, effort: küçük
**Neden:** arXiv:2503.24013 doğruluk ile doğallığın Pareto'da anti-korele olduğunu kanıtladı; tek 'iyileştir' komutu iki çelişen hedefi aynı anda veriyor. Anime altyazıda öncelik doğallık>doğruluk (akış kıran devriklik anlam kaybından daha tahribatlı). Rafineyi sadece fluency'e kilitlemek hem self-bias riskini düşürür hem kokuyu azaltır.
**Nasıl:** Rafine promptuna kısıt ekle: 'Anlamı, karakterleri, honorifics'i, bilgiyi DEĞİŞTİRME/EKLEME. Sadece devrik yapıyı, yapay sözlüğü, Japonca/İngilizce sözdizimi taklidini doğal Türkçeye çevir. Satır zaten doğalsa aynen bırak.' (Son madde common.js:202'de var, koru.) Taslak promptu ise hız+anlam odaklı kalsın — taslağa 'edebi/kaliteli ol' yükleme.
**Kaynak:** https://arxiv.org/pdf/2503.24013

### [4] AniList meta'yı (#71) karakter-sesi + tür/atmosfer BAĞLAMINA çevir  — impact: yüksek, effort: orta
**Neden:** 'AI tüm karakterleri aynı tonda konuşturuyor' şikayetinin doğrudan kökü. AniList verisi ZATEN çekiliyor (#71) ama glossary.js yalnızca özel isim tutuyor — kişilik/yaş/tür/özet hiç prompt'a girmiyor. Movie-meta çalışması başlık/tür/özet enjeksiyonunun doğruluğu artırdığını gösterdi; fansub'ların 'gizli silahı' karakter-sesi rehberi. Düşük efor çünkü veri elde.
**Nasıl:** glossary'yi genişlet: isim listesinin yanına anime türü (shonen/seinen/slice-of-life), 1-cümle atmosfer ve mümkünse ana karakterler için kısa kişilik etiketi (AniList karakter açıklaması/role'den türet). buildSystemInstruction'a kısa blok: 'Bu [tür] animede [atmosfer]. Karakter sesini koru: genç/neşeli→kısa enerjik cümle+argo serbest; yaşlı/resmi→ölçülü dil. Tüm karakterleri aynı kibar orta-register'a sokma.' Hem taslak hem rafine geçişine ver.
**Kaynak:** https://openreview.net/forum?id=YS3CbRf2Hk , https://guideencodemoe-mkdocs.readthedocs.io/overview/roles/

### [5] Rafine öncesi MQM-style hata-tespit mikro-adımı ekle (TEaR estimate)  — impact: yüksek, effort: orta
**Neden:** TEaR: kör refine mütevazı kazanç; hata-tipi tespitinden SONRA refine +2.48 COMET (Accuracy hatalarında +3.34). Pride&Prejudice: aynı-model self-refine'da self-bias monoton büyür — onu kıran şey yapılandırılmış harici sinyal. Hata listesi tam o sinyal. Tek tur yeterli (mevcut mimari doğru), 2. tur eklemeye gerek yok.
**Nasıl:** Rafine prompt'unu iki cümleye böl (tek çağrıda): 'Önce bu taslakta sorunlu satırları işaretle [TİP: Yanlış çeviri / Devrik Türkçe / Tutarsız isim / Karaktere uymayan ton / CPS aşımı]. Sonra SADECE işaretli satırları düzelt, doğal olanları aynen geçir.' DİKKAT: serbest 'step by step' YAZMA (CoT MT'de kelime-kelime çeviriye yol açıp kaliteyi düşürüyor) — yalnızca kapalı hata-tipi listesi ver. #73 (LLM-judge self-healing) için de zemin.
**Kaynak:** https://arxiv.org/abs/2402.16379 , https://arxiv.org/abs/2402.11436

### [6] Few-shot: 2-3 gerçek Türk-fansub satırını (kaynak→fansub TR çifti) prompt'a göm  — impact: orta, effort: orta
**Neden:** Few-shot araştırması: örnek KALİTESİ benzerlikten önemli; doğal Türk-fansub çifti modele 'bu register/doğallıkta çevir' sinyali verir. Submarine'de hiç few-shot yok. GDELT analizi few-shot yokluğunda Gemini'nin 'stilize/yapay' ifade ürettiğini gösterdi. Kalibre edici, kokuyu doğrudan azaltır.
**Nasıl:** animecix/HollySubs'tan elle seçilmiş 2-3 kaliteli, konuşma-dilinde, anime-karakteri örneği (orijinal JA/EN satır + doğal TR çeviri) sabit olarak buildSystemInstruction'ın anime bloğuna ekle. Seçim: kısa, argo/günlük, devrik-olmayan. Token maliyeti ihmal edilebilir (flash-lite). Mevcut #57 (turkcealtyazi/animecix native-TR kaynak) işiyle aynı ekosistemden besle.
**Kaynak:** https://arxiv.org/pdf/2408.00397

### [7] Glossary'yi Chain-of-Dictionary (CoD) zincirine çevir: kaynak→ara→TR  — impact: orta, effort: orta
**Neden:** CoD prompting düşük-kaynak çiftlerde chrF++'ı 13x'e kadar artırdı; sözlüğü zincir formatında (kaynak kelime → ara → hedef) vermek modelin köprü anlamını birlikte görmesini sağlıyor. Submarine glossary'si şu an düz isim listesi (glossary.js:144). Tutarlılık + doğru terim seçimi kazancı.
**Nasıl:** buildGlossaryHeader'ı (glossary.js:144) zincir formatına genişlet: sadece 'Naruto' değil, anlam taşıyan terimlerde 'nakama → companion → yoldaş/silah arkadaşı'. Özel isimler değişmez kalsın (verbatim kuralı korunur); sadece çevrilebilir kavram/güç adlarına zincir uygula. Bu terimleri ilk 3-5 bölümden veya AniList'ten türet.
**Kaynak:** https://aclanthology.org/2024.emnlp-main.55/

### [8] Sadece yüksek-riskli satırlar için back-translation (DUAL-REFLECT) tetikle  — impact: orta, effort: orta
**Neden:** DUAL-REFLECT back-translation sinyaliyle self-refine'ı +0.75 COMET güçlendiriyor, düşük-kaynak çiftlerde (TR uygun) daha güçlü. Ama 3x API çağrısı Render free-tier'da her satıra uygulanamaz — bu yüzden SADECE tetikleyici satırlara (CPS aşan, uzun, devrikScore yüksek) uygula. Self-bias'ı kıran en güçlü harici sinyal.
**Nasıl:** Rafine sonrası devrikScore (common.js:77) veya CPS eşiğini geçen satırlar için: TR'yi kaynağa geri çevir → orijinalle karşılaştır → fark noktalarını tek çağrıda düzelt. Sadece %5-10 satıra dokunur, maliyet kontrollü. Önce 1-5 maddeleri ölçülebilir tavanına ulaşınca devreye al (erken yapılırsa maliyet/kazanç düşük).
**Kaynak:** https://aclanthology.org/2024.acl-short.64/

### [9] 1-5 maddeler tavana ulaşırsa: rafine geçişini tek-tık büyük modele al (taslak lite kalsın)  — impact: yüksek, effort: orta
**Neden:** JP-TL-Bench: Gemini 2.5 Flash ≈ 2.5 Pro (%92 vs %96), Flash-Lite tavanı belirsiz. TEaR: daha güçlü critic = dramatik kalite; aynı model = sınırlı. Türkçe agglutinative tokenizasyon kalitesi büyük modelde daha iyi. Taslak ucuz (flash-lite), rafine akıllı (flash) = en iyi ROI. Ama önce sıfır-maliyetli prompt fixlerini tüket — model değişimi maliyet getirir.
**Nasıl:** #63 (model A/B) zaten pending. Taslak=flash-lite kalsın; refineMode çağrısını Gemini 2.5/3.x Flash'a yönlendir. Render free-tier maliyet kaygısıysa: yalnızca anime + yüksek-riskli satırlarda büyük model. Gemini 3.x'te temperature/top_p'yi DEFAULT'ta bırak (Google resmi: 3.x'te değiştirme döngü/bozulma yapıyor) ve thinking_level=minimal (CoT MT'ye fayda yok, maliyet+gecikme ekler).
**Kaynak:** https://arxiv.org/abs/2601.00223 , https://help.apiyi.com/en/gemini-3-5-flash-vs-3-1-flash-lite-translation-comparison-en.html

### [10] Kondensasyon hiyerarşisi + Netflix TR kurallarını CPS-QC'ye operasyonel kural olarak ekle  — impact: orta, effort: küçük
**Neden:** AI'ın sistematik hatası verbatim çeviri + CPS ihlali ('subtitle spam'); izleyici okuyamıyor (ölçülen %81.5 fazla okuma zamanı). Submarine CPS-QC var (#61/#64) ama 'kısalt' talimatı genel. Profesyonel kondensasyon hiyerarşisi + Türkçe-spesifik yazım (aksan, kesme işareti) somut, operasyonel kural — düşük efor, okunabilirlik kazancı.
**Nasıl:** Rafine/CPS promptuna sıralı hiyerarşi ver: '17 CPS aşılırsa şu sırayla kısalt: 1) dolgu sözcükleri (yani/işte/şey) sil, 2) tekrarları birleştir, 3) basit eşdeğer kullan (söyledi→dedi), 4) son çare cümleyi yeniden kur. İdiyomu SİLME, Türkçe karşılığıyla değiştir.' Türkçe yazım: 'aksan zorunlu (hâlâ/hala, kâr/kar); yabancı özel isim çekiminde kesme işareti.' 42 karakter/satır + max 2 satır kuralını eval harness'a (#62) ekle.
**Kaynak:** https://www.apptek.ai/post/condensation-of-spoken-text-or-how-to-create-readable-automatic-captions , https://partnerhelp.netflixstudios.com/hc/en-us/articles/215342858-Turkish-Timed-Text-Style-Guide

## Çelişkiler / nüanslar
- Refine kaç model gerektiriyor? 'ja-tr' ve 'model-prompt' mercekleri rafine için DAHA GÜÇLÜ model (Gemini 2.5 Flash / Claude Haiku) öneriyor (self-bias'ı kırmak + Türkçe tokenizasyon kalitesi). 'refine' merceği ise tam tersi self-bias riskine rağmen aynı modelle TEaR/DUAL-REFLECT'in (harici SİNYAL ekleyerek, model değiştirmeden) çalıştığını söylüyor. Pratik çözüm: önce sıfır-maliyetli sinyal-enjeksiyonunu (source-anchor + MQM-estimate) dene; ölçülebilir tavan kalmazsa rafineyi tek tık büyük modele al. İkisi çelişiyor değil, sıralı.
- Pivot (JA→EN→TR) konusunda çelişki: 'ja-tr' merceği explicit pivot prompt öneriyor; AMA Submarine'in kendi kod gerçeği (common.js:244 + proje hafızası) çoğu anime kaynağının zaten İngilizce fansub olduğunu, JA-only bloğun sadece sourceLang==='ja' iken çalıştığını gösteriyor. Yani pivot çoğu yolda ZATEN gerçekleşmiş durumda; explicit pivot sadece nadir saf-JA (Jimaku) yolu için anlamlı.
- Chain-of-Thought: 'model-prompt' ve 'ja-tr' mercekleri CoT'un MT'de kelime-kelime çeviriye yol açıp kaliteyi DÜŞÜRDÜĞÜNÜ söylüyor; AMA TEaR'ın MQM-estimate adımı bir tür yapılandırılmış akıl yürütme. Ayrım: serbest 'adım adım düşün' ZARARLI; yapılandırılmış hata-tipi listesi (MQM) FAYDALI. Rafine promptuna 'step by step' yazma; 'şu hata tiplerini bul' yaz.
- Translationese çözümü: tüm mercekler 'sadece prompt'ta doğal de demek işe yaramıyor, hatta kötüleştiriyor' diyor — ama yine de hepsi prompt-temelli rafine öneriyor. Çelişki görünürde; gerçek mesaj: GENEL 'doğal ol' işe yaramaz, SPESİFİK dilsel talimat (SOV/devrik yasağı, fansub-taklit, kondensasyon hiyerarşisi) + ayrı rafine geçişi işe yarar. Submarine'in refine promptu şu an genel tarafta.

## En iyi kaynaklar
- https://aclanthology.org/2024.eamt-1.17/ (RefineContrast: kaynağı çapa + 'kötü taslak' etiketi — sıfır-efor, doğrudan Submarine refine promptuna uygulanır)
- https://aclanthology.org/2025.acl-long.630/ (Lost in Literalism: rafine ile translationese %43→%25; genel 'doğal de' işe yaramaz, spesifik talimat şart)
- https://arxiv.org/abs/2402.16379 (TEaR: MQM-style estimate → refine; tek tur yeterli; hata-sinyali olmadan kazanç sınırlı)
- https://aclanthology.org/2024.acl-short.64/ (DUAL-REFLECT: back-translation sinyali self-refine'ı +0.75 COMET; düşük-kaynak çiftlerde daha güçlü — TR uygun)
- https://openreview.net/forum?id=YS3CbRf2Hk (Movie-meta: başlık/tür/özet promptu çeviri doğruluğunu artırıyor — AniList verisi zaten elde)
- https://arxiv.org/abs/2402.11436 (Pride and Prejudice: aynı-model self-refine'da self-bias monoton büyür; harici sinyal/oracle ile kırılır)
- https://pmc.ncbi.nlm.nih.gov/articles/PMC12286245/ (AI altyazı %81.5 daha fazla okuma zamanı = ölçülebilir bilişsel yük; literal kültürel çeviri kök neden)
- https://guideencodemoe-mkdocs.readthedocs.io/overview/roles/ (Fansub TL/TLC/Editor rol ayrımı + 'sesli okuma testi' = karakter-sesi doğrulaması)
- https://arxiv.org/abs/2601.00223 (JP-TL-Bench: Gemini 2.5 Flash ≈ 2.5 Pro %92 vs %96; Flash-Lite tavanı belirsiz — rafineyi Flash'a almanın zemini)

## Mercek başına ham bulgular (özet)

### Mercek: refine
- **TEaR: Aynı Modelle Refine GERÇEKTEN İşe Yarıyor — Ama Koşullu** (yüksek/küçük) — Submarine'in mevcut iki-geçişli yapısı Taslak+Rafine şeklinde — ama refine geçişi muhtemelen boş 'iyileştir' talimatı içeriyor. TEaR'dan öğrenilecek şey: rafine geçişini MQM-style hata tespitinden SONRA başlatmak. Pratik adım: önce Gemini'd
  - https://arxiv.org/abs/2402.16379
- **Aynı Model Kendi Kendini Refine Ederken 'Self-Bias' Tuzağı** (yüksek/küçük) — Submarine'de refine geçişi aynı Gemini modelini kullanıyorsa, model kendi taslağını 'beğenme' eğiliminde olup gerçek iyileştirme yapmayabilir. Bunu kırmak için: (1) refine prompt'una kaynak cümleyi de ver ve 'taslak çeviriyi dikkate almadan
  - https://arxiv.org/pdf/2402.11436
- **RefineContrast: 'Kötü Çeviri' Etiketi Eklemek Büyük Fark Yaratıyor** (yüksek/küçük) — Submarine'in refine prompt'unu şu an nasıl kurduğuna bağlı, ama büyük ihtimalle 'şunu iyileştir: [taslak]' şeklinde. Tek değişiklik: taslağı 'ZAYIF TASLAK' olarak etiketle ve kaynak altyazı satırlarını da prompt'a ekle. Prompt şablonu: 'Aşa
  - https://aclanthology.org/2024.eamt-1.17/
- **DUAL-REFLECT: Back-Translation Sinyali Self-Refine'ı +0.75 COMET Güçlendiriyor** (orta/orta) — Submarine'e tam DUAL-REFLECT implementasyonu: Taslak TR çevirisi + Kaynak (JA/EN) → Ek API çağrısı: TR'yi kaynak dile geri çevir → Geri çeviriyi orijinalle karşılaştır → Fark noktalarını listele → Bu listeyle son rafine geçişi yap. Maliyet:
  - https://aclanthology.org/2024.acl-short.64/
- **Doğruluk ile Doğallık Aynı Anda Optimize Edilemiyor — Refine Geçişi Hangisi İçin?** (yüksek/küçük) — Submarine'in mevcut refine geçişi tek bir 'iyileştir' komutu veriyor ama bu iki çelişen hedefi aynı anda veriyor. Bölme önerisi: Taslak geçişi → anlam doğruluğu öncelikli, hızlı. Rafine geçişi → YALNIZCA fluency/naturalness odaklı, anlam de
  - https://arxiv.org/pdf/2503.24013
- **Translationese (Devriklik) Prompt'la Değil, Refine Geçişiyle Azaltılıyor** (yüksek/küçük) — Submarine'in 'AI kokuyor / devrik' şikayetinin TEMELİ bu. Gemini flash-lite eğitimi doğruluğa odaklı, doğallık ikincil. Mevcut rafine geçişi zaten doğru yönde ama 'polish' prompt'u spesifik değilse etkisiz. Rafine prompt'una eklenecek fansu
  - https://aclanthology.org/2025.acl-long.630/

### Mercek: fansub
- **Fansub İş Akışının 7 Katmanlı Rolleri — Bant Bant Kalite Filtresi** (yüksek/küçük) — Submarine'e doğrudan uygulanabilir: Mevcut 'taslak → rafine' iki geçişi TL→Editor ayrımını simüle ediyor ama taslak geçişine TLC düşüncesi de eklenmeli. Rafine geçişine şu yönerge eklenmeli: 'Sen bir Türk anime editörüsün, sadece çeviriyi d
  - https://guideencodemoe-mkdocs.readthedocs.io/overview/roles/
- **Editor'ün 'Sesli Okuma Testi' — Doğallığın Tek Gerçek Sınavı** (yüksek/küçük) — Submarine sistem promptuna eklenmeli: 'Her satırı o karakterin yaşı, kişiliği ve duygusal durumuna göre değerlendir. Genç bir karakter için kısa, enerji dolu cümleler; yaşlı/bilge bir karakter için daha ölçülü, resmi bir dil kullan. Tüm kar
  - https://guideencodemoe-mkdocs.readthedocs.io/overview/roles/
- **Türk Fansub Sahnesinin Ana Kronik Sorunu: İkinci El Kaynak ve Literal Çeviri** (yüksek/orta) — Submarine'de kaynak dil tercihini gözden geçir: eğer hem JA hem EN kaynak mevcutsa, doğrudan JA→TR çevirisi daha doğal sonuç verebilir çünkü EN ara katmanının Japonca yapısına özgü yabancı sözdizimi Türkçeye de aktarılıyor. Ayrıca prompt'a 
  - https://otakuron.wordpress.com/2015/08/21/turkce-fansuba-neden-karsiyim/
- **TLC (Translation Checking) — Anlam Doğrulama Katmanı ve Glossary Yönetimi** (yüksek/küçük) — Submarine'in cross-episode glossary sistemi (AniList preseed + çeviriden öğrenme) zaten bu boşluğu kısmen dolduruyor. Bunu genişletmek için: rafine geçişine 'önceki bölümlerdeki glossary'i kontrol et, tutarsızlık varsa düzelt' talimatı ekle
  - https://fanlore.org/wiki/Translation_Checking
- **Fansub Editing'in 3 Tarzı: Literal, Standard ve Lokalize — Submarine'in Nerede Durması Gerektiği** (yüksek/küçük) — Submarine'in sistem promptuna 'stil kalibrasyonu' eklenmeli: 'Anime fansubbing standardı: Unlocalized-Standard arası tarz. Honorifikler (-san, -kun, -chan, -senpai, -sensei) korunur; isimler orijinal Japonca telaffuzuyla yazılır; ama cümle 
  - https://gist.github.com/YukinoAi/acea024631a2585aa592b16b4bde959f
- **AI Altyazı vs İnsan Çevirisi: Gözalım Ölçümüyle Kanıtlanmış Fark** (yüksek/küçük) — Bu bulgu Submarine için iki şey söylüyor: (1) 'AI kokusu' sadece estetik değil, ölçülebilir bir bilişsel yük meselesi. (2) Çözüm teknik değil, dilsel: kültürel adaptasyon, uygun register, metni yoğunlaştırma (gereksiz kelimeleri çıkarma). B
  - https://pmc.ncbi.nlm.nih.gov/articles/PMC12286245/

### Mercek: subtitle-craft
- **Türkçe Altyazı CPS Limitleri — Netflix Resmi Kuralı** (yüksek/küçük) — Submarine'in mevcut SYSTEM_INSTRUCTION prompt'unda CPS kısıtı zaten var (görev #61). Bu sayıları prompt'a sabit değer olarak ekle: 'Her satır 17 CPS'yi (karakter/saniye) aşmamalı. Çeviriyi bu sınıra sığdırmak için kaynak metni kısalt — sözc
  - https://partnerhelp.netflixstudios.com/hc/en-us/articles/215342858-Turkish-Timed-Text-Style-Guide
- **Satır Uzunluğu ve İki Satır Kuralı — Netflix/BBC/Amazon Standardı** (orta/küçük) — Submarine prompt'una: 'Her satır maksimum 42 karakter. İki satırı aşma. Türkçe uzun ekli kelimeler oluşturursa, cümleyi böl veya daha kısa eşdeğer kullan (ör. "söyledi" yerine "dedi").' Çeviri eval harness'ta (görev #62) CPL kontrolü eklene
  - https://subhero.io/blog/subtitle-standards-guide
- **Satır Bölme Kuralları — Sözdizimsel Birimler Birlikte Kalmalı (Göz Takip Araştırması)** (orta/orta) — Submarine'in iki geçişli refine aşamasında (görev #72) bir kural eklenebilir: Gemini'ye 'Satırları sözdizimsel birimler arasında böl. Asla şunları ayırma: isim+sıfat, özne+yüklem, bağlaç+cümlecik. Türkçe'de yardımcı eylem+asıl eylem grubunu
  - https://pmc.ncbi.nlm.nih.gov/articles/PMC7733619/
- **Kondensasyon Teknikleri — Sözlü Dili Yazıya Sığdırma Hiyerarşisi** (yüksek/küçük) — Submarine'in refine geçişine (görev #72) bu hiyerarşiyi ver: 'Çeviriyi kısaltmak zorundaysan şu sırayı takip et: önce dolgu sözcüklerini sil, sonra tekrarları birleştir, sonra basit eşdeğerleri kullan, son çare olarak cümleyi yeniden kur. İ
  - https://www.apptek.ai/post/condensation-of-spoken-text-or-how-to-create-readable-automatic-captions
- **AI Altyazı vs Profesyonel Fark #1 — Birebir Çeviri Felaketi (Kültürel Referanslar)** (yüksek/küçük) — Submarine'in sistem talimatına ekle: 'Kültürel referansları birebir çevirme. Türk izleyicisinin anlayacağı eşdeğer ifadeyi kullan. Japon nezaket formüllerini Türkçe kültüre uyarla: belirsiz ret = "şu an olmaz" veya "zor olur"; doğrudan özür
  - https://pmc.ncbi.nlm.nih.gov/articles/PMC12286245/
- **AI Altyazı vs Profesyonel Fark #2 — Verbatim Çeviri ve CPS İhlali** (yüksek/orta) — Submarine'de zaten bir CPS uyarı mekanizması var (görev #61). Buna ek olarak: eval harness'ta (görev #62) her satırın CPS'ini hesapla = karakter sayısı / saniye cinsinden süre. 17'yi aşan satırları logla. Uzun vadede: çeviri sonrası 'otomat
  - https://www.happyscribe.com/blog/ai-vs-human-subtitling-which-is-more-effective-for-educational-and-academic-content

### Mercek: ja-tr
- **Pivot prompting (JA→EN→TR) uzak dil çiftlerinde doğrudan çeviriden belirgin biçimde üstün** (yüksek/küçük) — Submarine TR, Japonca kaynak altyazıları için JA→EN pivot kullanmalıdır; ancak bu İngilizce fansub varsa zaten kullanılan yol. Japonca kaynak kullanıldığında prompt'a açık bir ara-adım talimatı eklenebilir: 'Önce Japoncayı zihninde İngilizc
  - https://arxiv.org/abs/2301.08745
- **LLM'lerin iç pivot (implicit semantic pivot) mekanizması: JA→TR çevirisinde İngilizce zaten devreye giriyor** (orta/küçük) — Submarine'de açık EN ara-adım kullanmak (explicit pivot prompt), modelin zaten yaptığı ama gizli tuttuğu işlemi görünür kılır ve doğrulama imkanı verir. Özellikle 2. geçiş (refine) aşamasında, LLM'e EN→TR düzeltme görevi verilebilir: 'Bu İn
  - https://arxiv.org/html/2505.16385v1
- **Japoncanın sıfır-zamir (zero pronoun) yapısı: LLM çevirilerinde özne kaybolması ve yanlış atıf** (yüksek/orta) — Submarine'de JA kaynak kullanılıyorsa: sistem prompt'una 'Japonca'da belirtilmemiş özneleri bağlamdan çıkar; Türkçe'de özne eklemeyi zorla değil, doğal ise bırak' talimatı eklenebilir. Daha da önemlisi, çeviri batchlerinde önceki satırları 
  - https://arxiv.org/pdf/2305.10196
- **Türkçe SOV kelime sırası ve LLM'lerin SVO hatasına düşmesi: 'AI kokusu'nun birinci nedeni** (yüksek/küçük) — Submarine'de refinement (2. geçiş) prompt'una 'Türkçede yüklem genellikle sona gelir; çevirini doğal Türkçe cümle düzenine göre yeniden sırala' talimatı eklenebilir. Ayrıca örnek satırlar (few-shot) seçilirken kasıtlı olarak Türkçe SOV yapı
  - https://www.researchgate.net/publication/383661645_Reordering_SOV-SVO_Language_Pairs_in_Machine_Translation
- **Türkçenin bitişimli (agglutinative) morfolojisi ve LLM tokenizasyon fertilitesi: neden 'soğuk' okunuyor** (yüksek/orta) — Submarine için doğrudan öneri: Gemini Flash Lite yerine Gemini 2.5 Flash veya Claude 3.5 Sonnet gibi daha güçlü tokenizasyona sahip modeller Türkçe kalitesini artırır (Task #63 model A/B testinde bunu ölçmek gerekiyor). Ayrıca çeviride kısa
  - https://arxiv.org/pdf/2601.13260
- **Chain-of-Dictionary (CoD) prompting: glossary'yi çeviri zincirinin içine gömmek kaliteyi 13x artırabiliyor** (yüksek/orta) — Submarine'in cross-episode glossary sistemi CoD prensibiyle çakışıyor. İyileştirme fırsatı: mevcut glossary sadece karakter/terim listesi olarak geçiyor; bunu CoD formatına dönüştürmek yani 'Japonca kelime → İngilizce → Türkçe' zinciri olar
  - https://aclanthology.org/2024.emnlp-main.55/

### Mercek: model-prompt
- **Gemini model hiyerarşisi: Japonca-İngilizce çeviri kalitesi sıralaması** (yüksek/küçük) — Submarine şu an flash-lite kullanıyor. JP-TL-Bench verisi açıkça gösteriyor: Gemini 2.5 Flash, 2.5 Pro ile neredeyse aynı kalite (%92 vs %96) ama Flash-Lite'ın kalite tavanı belirsiz. Anime altyazısı için JA kaynak çeviri yapıyorsanız, 2.5 
  - https://arxiv.org/abs/2601.00223
- **Flash-Lite ne zaman yeterli, ne zaman Flash'a geçmeli — karar matrisi** (yüksek/küçük) — Submarine'de JA→TR veya EN→TR genel anime diyaloğu için Flash-Lite yeterli. Ancak 'uzman terim yoğun' anime (bilim kurgu, dövüş sanatları, fantezi ile özel dünya inşası) için Flash'a geçiş anlam kazanıyor. Pratik öneri: mevcut batched-numbe
  - https://help.apiyi.com/en/gemini-3-5-flash-vs-3-1-flash-lite-translation-comparison-en.html
- **Temperature ayarı: Gemini 3.x için default dışına çıkma YASAK** (orta/küçük) — Submarine'in mevcut prompt kodunda temperature parametresi varsa Gemini 3.x için kaldırılmalı. Gemini 2.5 serisi kullanılıyorsa da default (1.0) bırakmak önerilen. Temperature azaltarak 'daha kararlı çeviri' beklentisi yanlış — Gemini 3 ail
  - https://ai.google.dev/gemini-api/docs/prompting-strategies
- **Glossary/Terminoloji enjeksiyonu: en yüksek ROI'li prompt tekniği** (yüksek/orta) — Submarine'in mevcut cross-episode glossary'si (Task #37, #71) araştırmanın önerdiği yöntemi uyguluyor. Eksik kalan boyutlar: (1) sadece karakter adları değil, anime'ye özgü kavram ve güç adlarını da glossary'e eklemek — AniList bu veriye sa
  - https://github.com/machinewrapped/llm-subtrans
- **İki-geçişli self-refine: translationese'i %43'ten %25'e indirdi (GPT-4 ölçümü)** (yüksek/küçük) — Submarine'in zaten iki-geçişli refine sistemi var (Task #72). Bu araştırma refine prompt'unun nasıl yazılması gerektiğini aydınlatıyor: 'Türkçede özgün yazılmış gibi okunacak şekilde yeniden yaz. Anlamı koru ama hedef dil idiomlarını, doğal
  - https://aclanthology.org/2024.eamt-1.35/
- **Chain-of-thought (düşünce zinciri) makine çeviri için ÇALIŞMIYOR** (orta/küçük) — Submarine'in refine geçişi için 'think step by step' veya düşünce zinciri promptu eklemenin anlamı yok. Thinking budget 0 (devre dışı) en iyi maliyet/kalite dengesi. Anlık anlam şöyle: flash-lite'ın thinking_level=minimal varsayılanı yeterl
  - https://arxiv.org/html/2510.11919

### Mercek: eval
- **BLEU neden yetersiz: anime/Türkçe için aktif yanıltıcı** (yüksek/küçük) — Submarine'de A/B harness (#62) ve refine kalite kapısı için BLEU kullanmak aktif olarak yanlış yönlendirici olur. BLEU çıktısını hiçbir yere entegre etme. Zaten kaçınılıyorsa teyit: doğru karar.
  - https://blog.pangeanic.com/evaluating-enterprise-mt-why-bleu-is-not-enough-and-how-comet-improves-quality-assessment
- **COMETKiwi (wmt22-cometkiwi-da): Submarine için en pratik referanssız QE modeli** (yüksek/orta) — Submarine eval harness (#62) ve A/B karşılaştırma (#63) için: `pip install unbabel-comet`, `from comet import download_model, load_from_checkpoint`, model='Unbabel/wmt22-cometkiwi-da', kaynak EN/JA satırı + TR çeviri satırı pair olarak gönd
  - https://huggingface.co/Unbabel/wmt22-cometkiwi-da
- **GEMBA / GEMBA-MQM v2: GPT-as-judge, referanssız, yüksek insan korelasyonu** (yüksek/orta) — Submarine'de ağır kalite kontrolü için (örneğin haftalık/aylık batch A/B karşılaştırma): GEMBA-MQM tarzı prompt'u Gemini 2.5 Flash ile uygula. Refine geçişi kararı için fazla pahalı; bunun yerine pointwise Gemini judge (aşağıda) kullan. GEM
  - https://github.com/MicrosoftTranslator/GEMBA
- **MQM hata taksonomisi: Türkçe doğallık ve devrik için hangi kategoriler kullanılmalı** (orta/küçük) — Submarine'in LLM-as-judge promptuna MQM-inspired sınıflandırma ekle: 'Aşağıdaki altyazı satırlarını değerlendir. Her satır için FLUENCY hatalarını (devrik cümle, dolgu kelimeler, İngilizce sözdizimi kopyası, gereksiz uzatma) ve ACCURACY hat
  - https://arxiv.org/pdf/2408.16390
- **LLM-as-judge protokolü: Gemini 2.5 Flash ile ucuz pairwise A/B değerlendirme** (yüksek/küçük) — Submarine A/B harness (#62, #63): Gemini Flash ile pairwise judge. Prompt: 'Aşağıda iki Türkçe anime altyazısı verilmiştir. Kaynak: [EN satır]. Çeviri A: [v1]. Çeviri B: [v2_refine]. Hangisi daha doğal ve akıcı Türkçe? Hangisi anime karakte
  - https://arxiv.org/pdf/2601.00223
- **TEaR framework: Çevir-Tahmin-Rafine döngüsü — refine kararını otomatik MQM ile ver** (yüksek/orta) — Submarine'in refine geçişi (#72) için: Gemini Flash'a taslak çeviriyi ver ve şunu sor: 'Bu Türkçe anime altyazısında aşağıdaki hata türlerini ara: devrik cümle, İngilizce sözdizimi kopyası, gereksiz dolgu, anlam atlanması, honorific yanlışl
  - https://arxiv.org/abs/2402.16379

### Mercek: competitors
- **Sahne Özeti (Scene/Batch Summary) ile Bağlam Aktarımı — llm-subtrans** (yüksek/orta) — Submarine'de her batch'e 1-2 satırlık sahne bağlamı (konu, aktif karakterler, duygu tonu) eklenmeli. Şu an batch numaralandırılmış satırlar gidiyor ama sahnenin ne hakkında olduğu gitmiyor. Anime için minimal meta: 'Sahne: okul, Konuşan: Na
  - https://github.com/machinewrapped/llm-subtrans
- **İki-Geçiş Bağlam Analizi + Çeviri Ayrımı — lepinkainen/subtrans** (yüksek/küçük) — Submarine'deki mevcut iki-geçişli sistem (taslak + refine) sadece fluency odaklı; ilk geçişte bağlam analizi (karakter isimleri, mekan, tür tespiti) yapılmıyor. Refine geçişine şu bilgiler eklenmeli: 'Bu dizi hakkında önceki bölümlerde tesp
  - https://github.com/lepinkainen/subtrans
- **Sohbet Geçmişi Olarak Bağlam Penceresi — chatgpt-subtitle-translator Agent Mode** (yüksek/küçük) — Submarine'in refine geçişi için pratik uygulama: refine talimatı statik değil dinamik olmalı. İlk taslak çevrildikten sonra, ilk 10-20 satıra bakarak 'bu bölümün tonu nedir, hangi hitap biçimi baskın?' tespiti yapılıp refine system prompt'u
  - https://github.com/Cerlancism/chatgpt-subtitle-translator
- **Subtitle'a Video/Film Meta-Bilgisi Enjeksiyonu — Movie-Meta Araştırması** (yüksek/küçük) — Submarine zaten Cinemeta'dan title/year çekiyor. Eksik olan: Cinemeta veya AniList'ten gelen bölüm özetinin (episode overview, genellikle 1-3 cümle) system prompt'un başına eklenmesi. Uygulama: cfg.episodeOverview değişkeni oluştur, mevcut 
  - https://openreview.net/forum?id=YS3CbRf2Hk
- **Expressiveness (Canlılık) Optimizasyonu: ALPO Tekniği — arxiv 2602.01068** (yüksek/küçük) — Submarine'in mevcut SYSTEM_INSTRUCTION'ında doğruluk vurgusu var ama expressiveness/canlılık vurgusu zayıf. Eklenecek ifadeler: 'Kelimesi kelimesine değil, duygusal atmosferi Türkçeye taşı. Türk seyircisinin doğal konuşma ritmiyle söyleyece
  - https://arxiv.org/html/2602.01068v1
- **Karakter Ses Profili (Voice Profile) Sistemi — Hibrid Fansub İş Akışı** (orta/orta) — AniList glossary preseed şu an karakter isimleri + hitapları çekiyor. Genişletme: AniList character description'larından 'konuşma stili' özeti çıkarılabilir. Pratik: her karakter için 1 satırlık konuşma notu glossary'ye eklenir: 'Uraraka Oc
  - https://www.alibaba.com/product-insights/ai-powered-anime-subtitle-translator-vs-fan-translated-scripts-where-do-cultural-idioms-get-flattened-or-enhanced.html