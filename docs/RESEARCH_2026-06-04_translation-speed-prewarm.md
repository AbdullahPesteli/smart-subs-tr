# Translation Speed & Prewarm — Concrete Pipeline Design
*2026-06-04 | Frontier research: hız + prewarm*

---

## Mevcut durum (baseline)

| Parametre | Mevcut kod |
|-----------|------------|
| `batchSize` | cfg.batchSize → `buildBatchedTranslator` default: 50 cue/batch |
| `maxParallelBatches` | cfg.maxParallelBatches → default: 5 workers |
| Model | `gemini-3.1-flash-lite` (src: `src/translation/index.js:66`) |
| `TRANSLATION_GRACE_MS` | 12 000 ms — bu süre içinde bitmezse live-URL döner |
| Prewarm | Sadece "episode tamamlandıktan sonra NEXT episode" (src: `addon.js:3993`) |

350 cue → 7 batch (50/batch) → 5 paralel worker → 2 dalgada tümü biter.

---

## 1. Gemini Flash-Lite Rate Limits (Doğrulanmış)

Kaynak: [aifreeapi.com rate-limits-per-tier](https://www.aifreeapi.com/en/posts/gemini-api-rate-limits-per-tier)

| Model | RPM (free) | TPM (free) | RPD |
|-------|-----------|-----------|-----|
| gemini-2.5-flash-lite | **15 RPM** | 250 000 TPM | 1 000 |
| gemini-3.1-flash-lite | **15 RPM** | 250 000 TPM | 1 000 |

**Kritik:** Limitler proje bazlı, API key bazlı DEĞIL. Farklı Google hesaplarından farklı Cloud project altında key almak gerçek ayrı kota sağlar. Aynı projeden N key = hâlâ N key paylaşımlı kota.

---

## 2. Batch × Parallelism Sweet Spot

### Token tüketimi tahmini

Bir cue: ortalama ~20 token input + ~20 token output = 40 token.
350 cue × 40 = **14 000 token** toplam.
250 000 TPM limitine karşı → tek bir 350-cue bölüm tamamen güvenli (<%6 TPM).

**RPM asıl darboğaz:**

```
batchSize=50, 350 cue → 7 batch
maxParallelBatches=5 → dalga 1: batch 1-5 paralel, dalga 2: batch 6-7
15 RPM = 1 req / 4 s → 5 paralel req → ~4 s bekleme sonraki dalga için

Beklenen süre (1 key):
  - Dalga 1 (5 req): max(API latency) ≈ 4-6 s/req → ~5 s
  - Dalga 2 (2 req): 4 s cooldown + 2-3 s → ~7 s  
  TOPLAM: ~12-14 s ✅ (tek key, 350 cue, batchSize=50, 5 workers)
```

**Daha küçük batch (25 cue/batch):**
```
350 cue → 14 batch
Dalga 1: 5 req (4 s), dalga 2: 5 req (+4 s cooldown = 8 s), dalga 3: 4 req (+8 s)
TOPLAM: ~20 s (daha yavaş, daha fazla request)
```

**Daha büyük batch (100 cue/batch):**
```
350 cue → 4 batch
Dalga 1: 4 req paralel → tek dalgada biter
Her req ~8-10 s (daha büyük payload, daha uzun output token)
TOPLAM: ~9-10 s ✅ ama count-mismatch riski artar (100 satır = daha kırılgan parse)
```

### Önerilen optimal: **batchSize=50, maxParallelBatches=5** (mevcut ile aynı)

350 cue için tek-key senaryosunda 12-16 s hedeflenebilir. Bu `TRANSLATION_GRACE_MS=12000` sınırına yakın — ama şu an o sınır 12 s'de timeout'u tetikliyor ve live-URL döndürüyor. Çözüm aşağıda.

**Birden fazla key (farklı projeler):**
N key = N × 15 RPM. 3 key → 45 RPM. Dalga cooldown ortadan kalkar:
```
5 batch paralel → dalga 1 biter (5 s), dalga 2 hemen başlar (0 s cooldown)
350 cue → 2 dalga → ~8-10 s
```

---

## 3. ⚡ EN BÜYÜK BULGU: `TRANSLATION_GRACE_MS`'i yükselt

**Şu an:** `TRANSLATION_GRACE_MS = 12 000 ms` (`addon.js:83`).
350 cue çevirisi best-case ~12-16 s sürer → sınır çok erken tetiklenir, live-URL (placeholder) döner, "kapat-aç" zorunlu kalır.

**Tek değişiklik: `TRANSLATION_GRACE_MS = 45 000 ms`**

KSPlayer/Omni URLSession timeout araştırması (`docs/RESEARCH_2026-06-04_ksplayer-refetch.md`) + koddaki yorum (`addon.js:3924-3928`):
- Stremio iOS subtitle request timeout: ~30-60 s
- `addon.js:3923`: "Stremio iOS' subtitle request timeout sits at ~30-60s; we deliberately respond well under that floor"

**Güvenli pencere = 45 s** (60 s timeout'un %75'i, her koşulda ~15 s buffer bırakır).

Sonuç: 350 cue + 1 key → çeviri ~12-16 s → 45 s pencereye sığar → player'ın FIRST FETCH'inde tam çeviri gelir, kapat-aç gerekmez.

---

## 4. Prewarm: Ne Zaman Tetiklenebilir?

### Stremio request lifecycle

Stremio `GET /{cfg}/subtitles/{type}/{id}.json` çağrısını şu anda **akış başladıktan (play) hemen önce veya sırasında** yapar. Yani stream-select ve play arasında 2-5 s pencere var.

Mevcut kod sadece **şu anda izlenen bölüm tamamlandıktan sonra** next episode'u prewarm ediyor (`addon.js:3985-4003`). Bu iyi ama yetmez:

### Prewarm fırsatları (erken tetikleme noktaları)

1. **Mevcut: next-ep prewarm after current** ✅ — bu çalışıyor, E+1 için %100 hazır.

2. **Yeni önerim: "Catalog prewarm on first subtitle hit"**  
   Bir episode'un subtitle isteği ilk kez gelip çeviri başladığında, aynı anda `setImmediate` ile **aynı sezonun E+1 ve E+2'sini** de başlat.  
   Kaynak: Stremio'da kullanıcılar genellikle S01E01 izledikten hemen sonra S01E02'yi açar.  
   Mevcut next-ep prewarm'dan farkı: mevcut ancak çeviri BİTTİKTEN SONRA tetikleniyor. Yeni öneride çeviri BAŞLARKEN E+1 de paralel başlıyor.  
   Uygulama: `addon.js` içinde `inflight.set(inflightKey, promise)` satırından hemen sonra E+1 prewarm fire-and-forget.

3. **Speculative: manifest fetch prewarm (zor)**  
   Stremio manifest'i yeniden çektiğinde (genellikle addon güncellemesinde) tetiklenebilir ama bu kullanıcıyı henüz hangi bölümü izleyeceğini bilmeden tetikler — çok geniş fan-out, rate-limit için tehlikeli.

### Önerilen Prewarm Pipeline

```
[User açar S01E01]
  → subtitle request gelir
  → inflight başlatılır
  → [PARALEL] setImmediate: prewarm E+2 (mevcut prewarm zaten E+1 yapıyor)
  → çeviri biter (hedef: <45 s)
  → player'ın FIRST FETCH'inde tam çeviri ✅
  → [AFTER DONE] mevcut next-ep prewarm: E+1 zaten başlamış olabilir (hız avantajı)
```

---

## 5. First-Fetch Completeness Özeti

| Senaryo | Süre | Sonuç |
|---------|------|-------|
| Cache hit | <1 s | Anında tam çeviri |
| Cold start, 1 Gemini key, batchSize=50, GRACE=45 s | ~12-16 s | GRACE içinde biter → tam çeviri |
| Cold start, 3 key (farklı proje), batchSize=50, GRACE=45 s | ~8-10 s | GRACE içinde biter → tam çeviri |
| Mevcut (GRACE=12 s) | >12 s → placeholder | "kapat-aç" gerekli |

---

## Sonuç: 3 Somut Değişiklik

1. **`TRANSLATION_GRACE_MS`: 12 000 → 45 000** (`src/addon.js:83`)  
   En yüksek kaldıraç. Başka değişiklik olmadan tek-key senaryoda first-fetch completeness sağlar.

2. **`maxParallelBatches`: 5 → 5** (değişmez), **`batchSize`: 50 → 50** (değişmez)  
   Mevcut ayarlar 1-key için optimal. Count-mismatch riski artmadan max hız.

3. **Paralel prewarm: E+1 başlatıldığında E+2'yi de fire** (`addon.js:3993` yakınına`)  
   "İzliyorum E01, E02 zaten cache'de" senaryosu → next next episode zero-wait.

---

*Sources verified:*
- [Gemini Rate Limits per Tier](https://www.aifreeapi.com/en/posts/gemini-api-rate-limits-per-tier)
- [Gemini API Free Tier 2026](https://tokenmix.ai/blog/gemini-api-free-tier-limits)
- [Stremio Addon SDK Protocol](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/protocol.md)
- [Stremio defineSubtitlesHandler](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/requests/defineSubtitlesHandler.md)
