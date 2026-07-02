# Submarine TR — Derin Davranış Auditi (2026-07-02)

**Yöntem:** 10 mercekli salt-okunur çok-ajanlı audit (Workflow, render-kuyruğu). Her bulgu satır-kanıtlı.
**Not:** Adversaryal doğrulama fazı kredi nedeniyle kesildi → bulgular tek-geçiş, satır-kanıtlı ama bağımsız çift-kontrol edilmedi. Uygulamadan önce her bulgunun satırını teyit et.
**Ham bulgu:** 71 → tekrarsız ~52. Kod DEĞİŞTİRİLMEDİ (audit fazı).

## Uygulama durumu (2026-07-02, iki turda ship edildi)

- **Tur 1** (commit `932ec89`): A grubu tamamı + B1/B4/B11 + C1 + D1 + E1/E3 (4 critical + öncelikli high). Canlı doğrulandı.
- **Tur 2** (commit `8e06549`, hotfix `2b18a55`): B/C/D/E/F gruplarının kalanı (~40 bulgu). Bilinçli atlanan: B14 (mimari — kaynak SRT cache-hit yolunda yok, re-fire ucuz değil), C3/C10/C11 (embed-pipeline'da daha derin yeniden yapılandırma gerektiriyor, oturum bütçesine göre riskli).
- **KRİTİK DERS:** D2 (SSRF DNS-pin) fix'i deploy sonrası AnimeTosho'yu tamamen kırdı (`animetosho.org`→`storage.animetosho.org` redirect'inde TLS sertifika uyuşmazlığı) — `npm test` yeşil kaldı (gerçek cross-host redirect'i test etmiyor), sadece deploy SONRASI aynı canlı diag endpoint'i tekrar çağırıp önceden çalışan bir btih'in artık başarısız olduğunu görerek yakalandı. Hotfix `2b18a55` ile düzeltildi + canlı doğrulandı (357 diyalog, tutarlı). **Ders: bu projede `safe-fetch.js`'e dokunan hiçbir değişiklik "testler yeşil" ile bitmiş sayılmaz — deploy sonrası gerçek bir diag/self-test endpoint'i MUTLAKA tekrar çağır.**

---

## A. BOŞ PICKER / HIZ — S2E1 boş-picker olayının kökü (EN YÜKSEK ÖNCELİK)

Client (Omni/Stremio iOS) ~30s'de bağlantıyı keser. Cevabı bloklayan her ağır senkron iş = boş picker.

| # | Sev | Bulgu | Yer |
|---|-----|-------|-----|
| A1 | 🔴 CRIT | Cache-miss'te `await probeReleaseHint` grace BAŞLAMADAN önce, promise DIŞINDA koşuyor → 3 stream-source SERİ (15+15+12s) = worst-case ~42s > 30s cutoff. 12s grace bu süreyi hiç saymıyor. | addon.js:3281 |
| A2 | 🔴 CRIT | Inflight-join yolu çeviri promise'ini `settleOrTimeout` OLMADAN tam bekliyor → picker'ı yeniden açan kullanıcı dakikalarca bloklanır. | addon.js:3529 |
| A3 | 🟠 HIGH | `EMBED_FALLBACK_MS=60_000` — kodun kendi belgelediği ~30s cutoff'un 2 katı; katalogsuz taze bölümde cevap hiç ulaşmaz. | addon.js:4805 |
| A4 | 🟠 HIGH | `fetchMultipleSubtitles`/`fetchAny` TÜM provider'ları SERİ geziyor (ilk hit'te durmuyor, provider başına 20s) → gerçek altyazının cache'e düşmesi dakikalara şişiyor. | subtitle/index.js:246 |
| A5 | 🟠 HIGH | `prewarmNextEpisode` fiilen ölü: yalnız 12s'de biten isteklerde tetikleniyor (soğuk AI yolu ~hep >12s), timeout/cache-hit/join yollarında hiç; sezon geçişini (S-final→S+1E1) bilmiyor. | addon.js:4703 |
| A6 | 🟠 HIGH | Upstash down/yavaş → hot-path'te istek başına 8s'e varan SERİ bloklamalar; circuit-breaker/filesystem-fallback yok, backend module-load'da sabitleniyor. | store/upstash.js:22 |
| A7 | 🟠 HIGH | `listCacheFilesByPrefix` "scoped SCAN" yorumuna rağmen TÜM keyspace'i cursor'la tarıyor; 34k key'de ~200-340 seri REST round-trip = 10-25s. Her embed cache-hit'inde. | cache.js:363 |
| A8 | 🟡 MED | Negatif stream-probe HİÇ cache'lenmiyor → stream'siz içerikte her açılış tam zinciri, üstelik aynı istekte 2× (pre-grace + RD-miss). | addon.js:2568 |
| A9 | 🟡 MED×3 | `/cache` long-poll her 500ms TÜM SRT gövdesini GET ediyor → istemci başına ~90-180 Upstash komutu + tekrarlı gövde transferi (free kota yakımı). | server.js:2197 |
| A10 | 🔵 LOW | STAGE 0.5 AnimeTosho btih(15s)+title(20s) SERİ → anime taze bölümünde kritik yola 35s ekleyebilir. | addon.js:3985 |

**Kök çözüm önerisi:** handler'a uçtan-uca deadline (`deadline = t0 + ~20s`); tüm `await probeReleaseHint`/`raceWithTimeout`/join yollarını bu deadline'a bağla; hazır değilse HEMEN cache-bust'lı "hazırlanıyor" entry + `cacheMaxAge:60` dön, ağır işi arka plana taşı (embed/çeviri zaten cache'e yazılıyor → sonraki açılışta görünür).

---

## B. ÇEVİRİ KALİTESİ / CACHE BOZULMASI — sessiz kötü-veri (30 gün kalıcı)

| # | Sev | Bulgu | Yer |
|---|-----|-------|-----|
| B1 | 🔴 CRIT | Refine (#72) fallback zinciri raw-MT'ye (gtranslate/deepl) düşünce İYİ primary cache `KAYNAK: … \|\| TASLAK: …` protokol-çöpüyle EZİLİYOR — guard yalnız primary'yi kontrol ediyor. | addon.js:4456/4460 |
| B2 | 🟠 HIGH | Refine'da satır-bazlı `translated[j] \|\| b.text` fallback'i, boş dönen tek satırda composite'i cache'e sızdırıyor (parity korunur, guard yakalamaz). | common.js:372 |
| B3 | 🟠 HIGH | gtranslate chunk "20 satırdan 1'i çevrildiyse başarı" sayıyor → yarı-İngilizce altyazı `_partialFailure` tetiklemeden 30 gün FINAL cache'leniyor. | google-translate.js:129 |
| B4 | 🟠 HIGH | `cacheTag` sabit-sıra listeden ilk enabled'ı yazıyor, dispatcher'ın gerçek primary'sini değil → `translationOrder` değişimi + keyless-floor/env-gemini `gemini_default`'ta çakışıyor, cache invalidate olmuyor. | addon.js:3066 |
| B5 | 🟡 MED | Alt varyantlar (`_ai_v1/_ai_v2`) `detectBadTranslation` QC kapısından geçmeden 30 gün cache'leniyor. | addon.js:4614 |
| B6 | 🟡 MED | `parseBatchOutput` mutlu yolda `[N]` indekslerini hiç doğrulamıyor (salt pozisyonel) → sayı tesadüfen tutunca sessiz satır kayması: yanlış çeviri yanlış timecode'a. (satır 116 ölü kod) | common.js:105 |
| B7 | 🟡 MED | `mismatchRetries=0` (UI'da izinli) → `withRetry` attempts=0 → `throw undefined` → worker catch'inde TypeError → çeviri KOMPLE düşer (fallback bile denenmez). | common.js:310 |
| B8 | 🟡 MED | `singleBatchMode` tüm dosyayı tek batch yaparken LLM 8192 output-token cap → uzun içerik ortada kesilir → tüm retry/fallback aynı sebeple → DOSYANIN TAMAMI `_partialFailure`. | index.js:124 |
| B9 | 🟡 MED | Glossary (#37) Türkçe çıktıdan "proper noun" topluyor; cümle-başı sıradan kelimeler (Sonra/Peki/Artık…) STOPWORDS'te yok → AniList karakter isimlerini MAX_TERMS=60 kapasiteden itiyor. | addon.js:4308 |
| B10 | 🟡 MED | `updateGlossary` atomik-olmayan GET→merge→SET → eşzamanlı bölümlerde lost-update, seri sözlüğü sessizce eriyor. | glossary.js:125 |
| B11 | 🟡 MED | Upstash write hatası yutuluyor, `ai_ok++`, kullanıcıya sonsuz "çevriliyor" placeholder'ı (dönüş null kontrol edilmiyor). | addon.js:4434 |
| B12 | 🟡 MED | Boyut guard yok — Upstash istek-limitini aşan büyük SRT yazma her seferinde sessizce düşer → kalıcı cache-miss + her istekte AI maliyeti. | cache.js:233 |
| B13 | 🟡 MED | "30 gün sliding window" YANLIŞ — read'de TTL tazelenmiyor; popüler içerik 30. günde düşüp bir izleyiciye full-pipeline ödetiyor. | cache.js:25 |
| B14 | 🔵 LOW | Refine tek-atımlık: setImmediate crash/kota ile yarım kalırsa taslak 30 gün cilasız; cache-hit yolunda re-fire yok. | addon.js:4449 |
| B15 | 🔵 LOW | `contextTailSize` backend #72 ile 8 default ama configure.html hâlâ 4 gönderiyor → UI config'lerinde yeni default ölü. | common.js:297 |

---

## C. EMBED / MKV DOĞRULUĞU — yanlış bölüm/track riski

| # | Sev | Bulgu | Yer |
|---|-----|-------|-----|
| C1 | 🟠 HIGH | `tryExtractFromCandidate` hata→`null` dönüyor; `runEmbedExtraction` null'ı failures'a itip `f.reason` deref ederken TypeError → aynı batch'teki TÜM başarılı çıkarımlar kayboluyor. | addon.js:1233 |
| C2 | 🟠 HIGH | `fetchRawByImdbEpisode` sezon-körü (`season` param yok) → çok-sezonlu animede yanlış sezonun bölümü "perfect-sync" etiketiyle cache'leniyor. | animetosho.js:342 |
| C3 | 🟠 HIGH | Multi-file/batch geç-btih ilk subtitle attachment'ını alıyor (bölüm ayrımı yok) → yanlış bölüm + cross-user hash-cache zehirlenmesi. | addon.js:1871 |
| C4 | 🟠 HIGH | Hash-cache anahtarı `linkIdx` = seçili+path-sorted dosyalardaki POZİSYON; file-selection kullanıcıdan kullanıcıya değişince aynı anahtar farklı bölüme denk geliyor (poisoning). Fix: stabil `file.id`. | addon.js:2032 |
| C5 | 🟡 MED | `pickBestTrack` Signs&Songs ayırmıyor + forced'ı yalnız label metninden anlıyor (Matroska FlagForced okumuyor) → tabela track'i tam diyalog yerine seçilip cache'lenebilir. | mkv/track-enum.js:127 |
| C6 | 🟡 MED | `extractXzUrl` view'daki İLK eng track'i alıyor; eng yoksa dil-doğrulamasız "herhangi bir dil" fallback (rus/ara → yanlış-kaynak çeviri). | animetosho.js:80 |
| C7 | 🟡 MED | Off-box worker kuyruğu + 6h dedup yalnız infohash ile anahtarlı (fileIdx yok) → season-pack kardeş bölümler birbirini eziyor / dedup'a takılıyor. | addon.js:515 |
| C8 | 🟡 MED | `low_memory` reddi (kod "marker yok" diyor) çağıranda 1h fail-marker cooldown'ına dönüşüyor → geçici RAM spike'ı embed'i 1 saat haksız blokluyor. | addon.js:1836 |
| C9 | 🟡 MED | MKV streaming extractor'da backpressure yok (`parser.write()` dönüşü yok sayılıyor, res pause edilmiyor) → 0.1-CPU'da baytlar heap'te birikip RAM şişiriyor. | mkv/subtitle-extract.js:212 |
| C10 | 🟡 MED | Embed extraction süreç-geneli eşzamanlılık sınırı yok + RAM guard hem TOCTOU hem ffmpeg-çocuklarına kör → eşzamanlı 2-3 istekte 512MB aşılabilir. | addon.js:1832 |
| C11 | 🔵 LOW | `bgRetryMissingCandidates` EMBED_INFLIGHT'a undefined'a çözülen sentinel koyuyor → join'leyen istek undefined alır, BG retry boyunca yeni extraction bloklanır. | addon.js:1350 |
| C12 | 🔵 LOW | `maybeDispatchWorker` 6h dedup'unda TOCTOU + in-memory (restart'ta sıfırlanır) → aynı infohash için çift GitHub Actions dispatch. | addon.js:502 |

---

## D. GÜVENLİK — public Render deploy

| # | Sev | Bulgu | Yer |
|---|-----|-------|-----|
| D1 | 🔴 CRIT | Config token (base64 modda HAM API anahtarları) `req.path` üzerinden log'a yazılıyor VE **auth'suz `/api/recent`** ile herkese açık dönüyor. Token → RD/Gemini kimlik sızıntısı. | server.js:2080 |
| D2 | 🟠 HIGH | SSRF DNS-rebinding TOCTOU: `assertSafeUrl` lookup'tan sonra `fetch` hostname'i BAĞIMSIZ yeniden çözüyor → kullanıcı-kontrollü `manifestUrl` metadata IP'ye (169.254.169.254) rebind edilebilir. | safe-fetch.js:97 |
| D3 | 🟡 MED | `/:cfg/diag/*` endpoint'leri rate-limit'siz + ağır dış çağrı/çeviri tetikliyor (rd-raw 11 RD çağrısı, probe gerçek handler) → kota yakma/free-tier DoS. | server.js:686 |
| D4 | 🟡 MED | `requireAdmin` ADMIN_SECRET yoksa sessizce açık (console.warn + next) → /api/errors + cache-wipe auth'suz; adminKey query param'dan da kabul (URL log'larına sızar). | server.js:1839 |
| D5 | 🟡 MED | `/api/migrate-config` yıkıcı config üzerine-yazma, rate-limit yok, "auth = iki token bilmek" → D1 sızıntısıyla config/secret ele geçirme zinciri. | server.js:1495 |
| D6 | 🔵 LOW | Worker/ingest secret + admin key karşılaştırmaları `!==`/`===` (sabit-zamanlı değil) → timing side-channel. | server.js:1078 |

---

## E. GÖZLEMLENEBİLİRLİK — "boş geldi" vakası loglardan teşhis edilemiyor

| # | Sev | Bulgu | Yer |
|---|-----|-------|-----|
| E1 | 🟠 HIGH | Subtitle handler'ın CEVAP SÜRESİ hiçbir yerde ölçülmüyor (ne log ne metrik) → kanıtlı "yavaş cevap = boş picker" vakası teşhis edilemez. | server.js:1965 |
| E2 | 🟠 HIGH | Her BAŞARILI istek WARN olarak loglanıyor → 50'lik warn-ring + 200'lük Upstash persist ring'i rutin trafikle taşıp gerçek hataları eviction ediyor (ring'in var olma amacını bozuyor). | server.js:2080 |
| E3 | 🟠 HIGH | Metrics kapsam boşluğu: toplam istek / boş-picker / no_source sayaçları YOK → kritik senaryonun oranı hesaplanamıyor; total-failure yolu hiç bump'lamıyor. | addon.js:4851 |
| E4 | 🟡 MED | Provider hataları (429/timeout/geçersiz key) yalnız console; error-log/metrics'te iz yok → "kaynak yok" ile "provider çöktü" ayırt edilemiyor. | subtitle/index.js:198 |
| E5 | 🟡 MED | Handler catch'i `empty_source` + beklenmeyen hataları (deferred geç-reject dahil) error-log'a düşürmüyor. | addon.js:4797 |
| E6 | 🟡 MED | AnimeTosho btih birincil yolunda HTTP-hata (403/429) log'suz null → IP-blok "sub yok" ile aynı görünüyor, miss/attempt metriği yok. | animetosho.js:290 |
| E7 | 🟡 MED | Request-id/correlation yok → eşzamanlı isteklerde tek kullanıcının S2E1'ini uçtan uca izlemek imkânsız. | addon.js:2653 |
| E8 | 🟡 MED | `/:cfg/diag/probe` recentErrors var olmayan alanları map'liyor (`e.category`/`e.level` yerine `source`/`severity`) → severity/source düşüyor. | server.js:525 |
| E9 | 🟡 MED | `/api/metrics`'in raporladığı `ai_bad_quality` hiçbir yerde artırılmıyor → kalıcı 0 (yanıltıcı "kalite kapısı hiç tetiklenmiyor"). | server.js:1059 |
| E10 | 🔵 LOW | `/:cfg/diag/probe` başlığı "çeviri tetiklemez, hammer'lamak güvenli" diyor ama gerçek `addon.handler`'ı çağırıp çeviri BAŞLATIYOR. | server.js:244 |

---

## F. KAYNAK / BELLEK — Render 512MB / Upstash kota

| # | Sev | Bulgu | Yer |
|---|-----|-------|-----|
| F1 | 🟡 MED | KITSU_CACHE / MAL_CACHE / _workerDispatchedAt / ANILIST_CHAR_CACHE sınırsız in-memory Map (eviction yok); keepalive süreci haftalarca ayakta → kullanıcı-güdümlü id'lerle sınırsız büyür. | addon.js:2868 |
| F2 | 🟡 MED | Tek taze istek 5'e kadar koordinasyonsuz paralel `translateBlocks` tetikliyor (refine + 2 alt + prewarm + embed) — aynı Gemini key havuzunda global sınırlayıcı yok. | addon.js:4452 |
| F3 | 🔵 LOW | gtranslate `translateChunks` 429 dahil HER hatada chunk başına ~20 paralel tek-satır isteğe patlıyor (6 worker=~120 eşzamanlı) → limitlenen IP'yi daha da yakıyor. | google-translate.js:169 |
| F4 | 🔵 LOW | `clearAllCache` Upstash şubesi `scanAll` default maxKeys=10000'e takılıyor → 34k key'de purge kısmi, "başarılı" görünüyor. | cache.js:446 |
| F5 | 🔵 LOW | `clearAllCache` filesystem şubesi `.meta.json` sidecar'ları silmiyor → stale `embedFailed` marker'ları hayatta kalıyor (Upstash şubesiyle tutarsız). | cache.js:466 |
| F6 | 🔵 LOW | `buildCacheKey` extra-tag nokta-strip (`gpt-4.1`→`gpt-41`) + slug `':'`→`'_'` çökmesi → farklı model/id aynı key'de birleşebilir. | cache.js:90 |

---

## Öncelik sırası (etki × düşük-effort)

1. **A1+A2+A3 (boş picker)** — handler deadline + join/last-hope grace. Kullanıcının 1 numaralı şikâyeti. effort: small-medium
2. **B1 (refine cache ezme)** — refineMode'da dispatcher'ı LLM-only'e filtrele + accept-gate içerik kontrolü. effort: small
3. **D1 (token sızıntısı)** — req.path maskele + /api/recent redakte/auth. effort: small
4. **C1 (batch TypeError)** — extract catch'inde null yerine `{ok:false,reason}`. effort: small
5. **E1+E3 (latency/metrics)** — t0 ölçümü + subs_req sayaçları → sonraki "boş geldi" empirik teşhis edilir. effort: small
6. **B3+B4 (yarı-EN cache + tag)** — chunk-başarı semantiği + gerçek-primary cacheTag. effort: small

> Grup A çözülmeden önce grup E (özellikle E1 latency ölçümü) ship edilirse, A'nın gerçekten çözülüp çözülmediği kanıtla doğrulanabilir.
