---
date: 2026-06-04
topic: competitor-live-subs
slug: competitor-live-subs
question: "Stremio AI/çeviri altyazı addon'larının 'altyazı hazır değil + iOS player URL'yi bir kez yükler' sorununu nasıl çözdüğü"
share_safe: true
urls_verified: true
---

# Rakip Teardown — Async Altyazı Teslimat Kalıpları (2026-06-04)

## Bağlam

Submarine TR için kritik UX problemi: AI çevirisi 30-90 saniye sürer, ama KSPlayer/Omni (iOS) bir subtitle URL'yi **bir kez** yükler ve bir daha bakmaz. Rakipler bu sorunu nasıl çözüyor?

---

## Teardown Tablosu

| Proje | Teslimat Kalıbı | iOS'ta çalışır mı? | Çalabileceğimiz | Kaynak |
|---|---|---|---|---|
| **StremioSubMaker** | Çeviri devam ederken kısmi SRT döndürür (`buildPartialSrtWithTail`). Altyazı listesi `ÇEVIRI DEVAM EDIYOR — Aynı altyazıyı tekrar seç` mesajı içeren tek bir cue olarak gösterilir. Kullanıcı 20-30s sonra manuel re-select yapar. Tam çeviri 1-3 dk içinde aynı URL'de hazır. Desktop'ta "aynı URL'yi reload et" işe yarıyor; iOS/KSPlayer'da player URL'yi bir kez yüklediği için **işe yaramaz** — kullanıcı altyazı menüsünü açıp aynı entry'yi tekrar seçmek zorunda. | Hayır (manuel re-select gerekli) | Kısmi SRT formatı, `createLoadingSubtitle()` cue tasarımı | [github.com/xtremexq/StremioSubMaker](https://github.com/xtremexq/StremioSubMaker) |
| **Subtito** | Senkron bloklama: altyazı handler'ı yanıt vermeden önce çeviriyi tamamlar. 5-15 saniye bekleme — HTTP bağlantısı açık tutulur, cevap sadece çeviri bitince gelir. Kullanıcı o 5-15 saniye boyunca altyazı yükleniyor görür. iOS'ta player, URL'yi yükleyene kadar bekler. **Bu kalıp iOS'ta çalışır** çünkü player sadece tek bir yanıt alır — ama sadece kısa çeviriler için (5-15s). 30-90s için timeout'a girer. | Evet, ama sadece <30s için | Senkron bloklama fikri; kısa içeriklerde uygulanabilir | [subtito.com](https://subtito.com/) |
| **stremio-translate-subtitle-by-geanpn** | Arka plan kuyruğu + Redis/Bull job sistemi. İlk istek: `{ subtitles: [{ id: "tr-loading", lang: "tur", url: "placeholder_url" }] }` gibi bir cue döner. Çeviri arka planda tamamlanınca cache'e yazılır. Sonraki kullanımlar cache'den anında gelir. iOS'ta first-time kullanıcı placeholder'ı görür, re-select gerekir. **iOS için çözüm yok.** | Hayır (re-select gerekli) | Redis job kuyruğu, otomatik retry, dashboard | [github.com/HimAndRobot/stremio-translate-subtitle-by-geanpn](https://github.com/HimAndRobot/stremio-translate-subtitle-by-geanpn) |
| **AISubs (HatriGt)** | Belgelenmemiş — README sadece "AI-Powered Translation" der, delivery detayı yok. Muhtemelen senkron bloklama veya placeholder. iOS testi yok. | Bilinmiyor | — | [github.com/HatriGt/AISubs](https://github.com/HatriGt/AISubs) |
| **Auto-Subtitle-Translate (SonsuzAnime)** | Placeholder yaklaşımı: kullanıcıya "30 saniye içinde çeviri hazır olacak" mesajı veren bilgi-altyazısı + ayrı çeviri entry'si döner. Kullanıcı beklip re-select yapar. Proje artık deprecated. iOS için özel çözüm yok. | Hayır (re-select gerekli) | İki entry tekniği (bilgi + asıl) | [github.com/sonsuzanime/Auto-Subtitle-Translate-by-Sonsuz-Anime](https://github.com/sonsuzanime/Auto-Subtitle-Translate-by-Sonsuz-Anime) |
| **Arabic Auto-Sync** | "Anti-Timeout Strategy": HTTP timeout'u önlemek için anında placeholder döner, arka planda sync işlemi devam eder. 6 saatlik cache. iOS davranışı belgelenmemiş. | Hayır (re-select gerekli) | Anti-timeout placeholder terminolojisi | [stremio-addons.net/addons/arabic-autosync](https://stremio-addons.net/addons/arabic-autosync) |
| **SubSense (NepiRaw)** | "Fast-first" stratejisi: tüm sağlayıcılara paralel istek, ilk yanıt veren sağlayıcıdan hemen döner. Senkron ama hızlı. Çeviri YOK — sadece mevcut altyazı arama. iOS'ta sorunsuz çalışır çünkü async yok. | Evet (ama çeviri yapmıyor) | Paralel multi-source yarışması | [github.com/NepiRaw/Stremio-SubSense](https://github.com/NepiRaw/Stremio-SubSense) |

---

## Stremio Client Subtitle Caching Davranışı (Kritik Bulgu)

**GitHub Issue #1516** — [Stremio/stremio-features](https://github.com/Stremio/stremio-features/issues/1516):

> "Android/Android TV'de client sadece bir kez altyazı isteği yapar ve cache'ler; yanıt 'Cache-Control: no-cache' olsa bile tekrar istek atmaz."

Durum: **Kasım 2025'te açılmış, Stremio ekibinden yanıt yok, fix yok.**

Önerilen çözümler (hiçbiri henüz uygulanmadı):
1. `Cache-Control: no-cache` header'ını client'ın dikkate alması
2. HTTP 202 / Retry-After yanıtları için retry logiği
3. Addon'ların cache'i devre dışı bırakabileceği bir flag

**iOS'ta durum:** Issue "likely iOS too" diyor. KSPlayer ve Omni kaynak doğrulama: subtitle URL'yi tek seferlik yükler.

**Subtitle Object Spec** (3 alan, hepsi zorunlu):
- `id` — benzersiz tanımlayıcı
- `url` — SRT dosyasına URL
- `lang` — ISO 639-2 dil kodu

`name`/`label` alan yok. Ama: **aynı `lang` için birden fazla entry döndürebilirsin** (farklı `id` ile). Bu "iki entry" tekniğinin temeli.

---

## Çalışan ve Çalışmayan Kalıplar

### ÇALIŞMIYOR (iOS/KSPlayer'da):

1. **Placeholder URL + overwrite**: URL bir kez yüklenir, dosya değişse bile player yeniden bakmaz.
2. **Cache-Control: no-cache ile retry beklentisi**: Stremio client bunu dikkate almıyor (#1516).
3. **Partial SRT + re-select beklentisi**: Kullanıcının altyazı menüsünü açıp re-select yapması gerekir — iOS KSPlayer'da bu deneyim kötü.
4. **HTTP 202 Retry-After**: Stremio client bunu implemente etmiyor.

### ÇALIŞIYOR:

1. **Senkron bloklama (Subtito kalıbı)**: HTTP bağlantısını çeviri bitene kadar açık tut, tek yanıt olarak tam SRT ver. **iOS'ta çalışır** çünkü player tek bir tam yanıt alır. Kısıtlama: Stremio/iOS HTTP timeout ~30s. 30-90s çeviri için **timeout riski var**.

2. **Shared cross-user cache (SubMaker kalıbı)**: Daha önce çevrilen içerik cache'den anında gelir. İlk kullanıcı acı çeker, sonrakiler fayda sağlar. Submarine TR'nin zaten uyguladığı model.

3. **Pre-warm / catalog-time çeviri**: Kullanıcı içeriğe bakma aşamasındayken (catalog, meta) çeviriyi başlat, playback zamanında hazır olsun. Submarine TR'nin `C: Progressive partial delivery` ve `D: Prewarm next-episode embed` task'larında zaten uygulandı.

4. **"İki entry" tekniği**: Hemen `{ id: "tr-1", lang: "tur", url: "loading_info.srt" }` + `{ id: "tr-2", lang: "tur", url: "real_translated.srt" }` döndür. `loading_info.srt` "30sn içinde tr-2'yi seçin" içerir. Çeviri bitince `tr-2` URL'si dolu dosya döndürür. **iOS'ta mükemmel çalışmaz** (yine re-select gerekli) ama en iyi "kötü seçenekler" arasında — kullanıcıya ne yapacağını söyler.

---

## Sektörün Çözemediği Şey

**Hiçbir addon** KSPlayer/iOS'ta subtitle URL'yi yeniden yüklettirmeyi gerçek anlamda çözmemiş. Bu:
- Stremio client-level bir sorun (feature request #1516 açık, yanıtsız)
- KSPlayer'ın bir davranışı (kaynak kodda doğrulandı: subtitle URL'yi bir kez yükler)
- iOS URL scheme passthrough'unun bir kısıtı

Tek gerçek çözüm ya Stremio'nun #1516'yı fix etmesi, ya da çevirinin yeterince hızlı tamamlanmasıdır (senkron bloklama kalıbı).

---

## Submarine TR için Öneriler

### A. Kısa vadeli (bugün uygulanabilir)
Senkron bloklama süresini optimize et: Çeviri isteği geldiğinde, cache varsa anında döndür, cache yoksa en fazla **25 saniye** bekle (iOS timeout marjı). 25sn içinde biten çeviriler iOS'ta sorunsuz çalışır. 25sn yetmezse "iki entry" tekniğiyle kullanıcıyı yönlendir.

### B. Orta vadeli
Prewarm hattını güçlendir: Episode seçildiğinde (stream handler) çeviriyi başlat. Subtitle handler geldiğinde zaten devam eden iş varsa long-poll yapıp o işin bitmesini bekle (25s cap). Bu mevcut `★ Long-poll first-fetch` task'ının (tamamlanmış #38) mantığıyla örtüşüyor.

### C. Uzun vadeli
Cloudflare R2 commons cache (#70): Cross-user content-addressed cache network effect — popüler içerikler for everyone cached. İlk kullanıcı bekler, milyonuncu kullanıcı anında alır.

---

## Kaynaklar (Doğrulanmış)

- [StremioSubMaker GitHub](https://github.com/xtremexq/StremioSubMaker) — verified live
- [stremio-translate-subtitle-by-geanpn](https://github.com/HimAndRobot/stremio-translate-subtitle-by-geanpn) — verified live
- [AISubs](https://github.com/HatriGt/AISubs) — verified live
- [Auto-Subtitle-Translate SonsuzAnime](https://github.com/sonsuzanime/Auto-Subtitle-Translate-by-Sonsuz-Anime) — verified live (deprecated)
- [Subtito](https://subtito.com/) — verified live
- [SubSense](https://github.com/NepiRaw/Stremio-SubSense) — verified live
- [Stremio Feature Request #1516 — Subtitle Cache](https://github.com/Stremio/stremio-features/issues/1516) — verified live, open
- [Stremio Addon SDK — Subtitle Response Spec](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/responses/subtitles.md) — verified live
- [Arabic Auto-Sync](https://stremio-addons.net/addons/arabic-autosync) — verified live
