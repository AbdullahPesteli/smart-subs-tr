---
tarih: 2026-06-03
konu: Altyazı keşif kapsamı + çoklu AI alternatifi + sync
mod: focused-deep (9 paralel araştırma ajanı)
durum: sentez tamam, Tier A uygulamada
---

# Submarine TR — Altyazı Kapsama & Alternatif Araştırması

## Kuzey yıldızı
Her başlık için daha çok çevrilebilir altyazı bul + daha çok farklı AI alternatifi üret → kullanıcı (anime, Türkçe kıt) her bölümde sync'i tutan bir seçenek bulsun.

## KÖK NEDEN — "AI neden 1 tane?" (3 ajan teyit)
- `src/subtitle/index.js` `fetchAny` (~167-179): ilk geçerli sağlayıcıda `return` → tek sonuç, havuzlama yok.
- `tryFetch` (`addon.js:3264-3303`) → `fetchSubtitle` (=fetchAny) → her dilden TEK sonuç.
- `wave1` = priorityLangs (İngilizce içerikte genelde `['en']`) → 1 kaynak → `altSourceSubs=[]` → 1 AI.
- SubDL `subs_per_page=5` çekiyor ama `:114` `subs[0]` kullanıyor. OpenSubtitles `:144` `data[0]`. Gestdown/Jimaku aynı.
- **`fetchMultiple` (`index.js:210-283`) ZATEN VAR** (çapraz-sağlayıcı, sha1 dedup) ama yalnızca smart-skip (hazır-TR) yolundan çağrılıyor (`addon.js:3131`). AI yolu kullanmıyor. **Boşluk burada.**

## REÇETE (öncelik sırası)

### Tier A — yarın, en yüksek ROI, en küçük değişiklik
1. **AI yolunda `fetchMultiple` kullan** → 2-3 AI alternatifi. wave1'den sonra, aynı kaynak-dil için `getSubtitle().fetchMultiple({sourceLang, totalLimit:3, perProvider:2})` çağır, distinct olanları `altSourceSubs`'a ver. Mevcut `meta.variants` mekanizması "AI ÇEVİRİ" kardeş girişleri yapar. (Arka planda, primary'yi yavaşlatmadan.)
2. **SubDL `subs_per_page` 5→30** (`src/subtitle/subdl.js:63`).

### Tier B — bu hafta
3. `fetchMultipleSubtitles` ekle: subdl.js, opensubtitles.js, gestdown.js (sadece subsource+wyzie'de var).
4. **Animetosho** sağlayıcısı (anime, JSON API `feed.animetosho.org/json`, AniDB id, MKV indirmeden release-eşli ekli altyazı). En yüksek anime kazancı. AniList↔AniDB map: `Anime-Lists/anime-lists`.
5. **turkcealtyazi.org** (DOĞRUDAN Türkçe, IMDB-id, scrape + Cloudflare/residential proxy). Hit varsa AI'ı tamamen atlar. Referans: `gorlev/turkcealtyaziorg-stremio-addon` scraper.js.
6. **Hash-first**: RD hash'ini bir kez hesapla (zaten yapılıyor), OS+SubDL+**BSPlayer (yeni)** sağlayıcılara aynı hash ile sor → birebir-senkron altyazı. BSPlayer aynı OS 64-bit hash'i kullanır, sıfır marjinal maliyet, ekstra uploader havuzu.

### Tier C — daha büyük
7. **alass oto-sync** (Task #35): `alass-linux64` 3MB statik binary, SRT-to-SRT (ses/ffmpeg gerekmez). Her AI/web sub'unu **embed'e (perfect-sync referans)** hizala → tüm alternatifler birebir senkron olur. Embed yoksa JS anchor-match fallback.
8. **Pool-mode agregasyon** (a4kSubtitles deseni): tüm sağlayıcıları paralel sor + havuzla + dedup + çok-anahtarlı sırala (release-match > moviehash > dosya-adı benzerliği > rating). Sadece AI-miss senaryosunda tetikle (rate-limit güvenliği).

## Eklenebilecek sağlayıcılar (değer sırası)
| Sağlayıcı | Erişim | Çoklu? | TR | Anime | Not |
|---|---|---|---|---|---|
| OpenSubtitles.com REST v2 | key, per_page=100 | ✅ | ✅ | orta | v1'den zengin |
| Podnapisi JSON | keysiz | ✅ | ✅ | orta | kolay |
| Animetosho | keysiz JSON | ✅ | ✗ | ✅✅ | anime #1 |
| turkcealtyazi.org | scrape+proxy | ✅ | ✅✅ | orta | DOĞRUDAN TR |
| BSPlayer | moviehash SOAP | hash | düşük | düşük | bedava sync |
| Subf2m (subscene halefi) | scrape/Wyzie | ✅ | ✅ | düşük | TR güçlü |

**Viable değil:** TurkAnime/Anizm (TR var ama hardsub/gömülü, .srt yok), nyaa (torrent), Subscene (kapandı, halefi SubDL — zaten var), OS XML-RPC (29 Oca 2026 kapandı).

## Fallback zinciri durumu
`SOURCE_LANG_FALLBACK_CHAIN = ['en','ja','es','fr','de','it','pt','ru','ko','zh','ar']` ÇALIŞIYOR. Uyarı: `skipWideFanout` (Cinemeta-bilinmeyen + en) STAGE 2'yi tamamen atlıyor — agresif, nadir boş-kalma riski.

## Kaynaklar (doğrulanmış)
- a4kSubtitles: github.com/a4k-openproject/a4kSubtitles (search.py sorter)
- Stremio-SubSense: github.com/NepiRaw/Stremio-SubSense (10 sağlayıcı agregatör)
- Wyzie sources: docs.wyzie.io/subs/sources
- alass: github.com/kaegi/alass (linux64 3MB, SRT-to-SRT)
- Animetosho: feed.animetosho.org/json
- turkcealtyazi scraper: github.com/gorlev/turkcealtyaziorg-stremio-addon
- BSPlayer hash: github.com/realgam3/service.subtitles.bsplayer
- OpenSubtitles REST: opensubtitles.stoplight.io/docs/opensubtitles-api
