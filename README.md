# SmartSubs TR

AI-translated Turkish subtitles for Stremio. **Mobile-first.** Single request, fully translated response.

## Neden bu addon? (SubMaker, geanpn, SonsuzAnime'den farkı)

Mevcut AI altyazı eklentilerinin **mobile clientlerde çalışmama** sorununa karşı yazıldı. Onların ortak hatası: ilk istekte "Loading..." placeholder dönüp çeviriyi arka planda yapıyorlar, kullanıcının reload yapmasını bekliyorlar.

Ama iOS / Omni / KSPlayer **reload yapmaz**. Tek istek atıp cache'ler. Sonuç: çeviriler hiç gelmez.

**SmartSubs TR farklı çalışır:**

1. Stremio altyazı isteğini gönderir → response **çeviri bitene kadar** açık tutulur (~15-25 sn)
2. Cevap döndüğünde URL direkt **dolu** SRT'ye işaret eder
3. Mobile client tek istekle tam dosyayı alır, reload gerekmez

Bu davranış Stremio'nun 30 saniyelik timeout'una sığması için **batch + paralel** Gemini Flash Lite kullanır (varsayılan 50 satır/batch × 5 paralel = ~3 round = 15-20 sn).

## Özellikler

- **Configurable addon**: API key'lerini /configure UI'ından gir, base64 olarak manifest URL'sine gömülür. Server stateless.
- **Multi-key rotation**: Gemini free tier limitini aşmak için birden fazla key ekle, round-robin kullanılır.
- **File-based cache**: Aynı bölüm için ikinci istek <100ms döner.
- **In-flight de-duplication**: 5 client aynı anda aynı bölümü isterse, tek çeviri çalışır, hepsi aynı sonucu alır.
- **Mobile-first**: Stremio Desktop, iOS Lite, Stremio Mobile, Omni, Stremio Web — hepsinde çalışır.
- **Graceful fallback**: Gemini hata verirse o batch'in satırları kaynağındaki İngilizce metinle kalır (boş bırakmaz).

## Local kurulum

```bash
git clone <your-repo-url> smart-subs-tr
cd smart-subs-tr
cp .env.example .env
npm install
npm start
```

Tarayıcıda aç: `http://localhost:7050/configure`

API key'lerini gir, "Install in Stremio" tıkla. Stremio açılır, addon yüklenir.

## API key nasıl alınır

### Gemini (zorunlu, ücretsiz)

1. <https://aistudio.google.com/apikey>
2. "Create API key" tıkla
3. Key'i kopyala (`AIzaSy...` ile başlar)
4. Configure UI'da yapıştır. Birden fazla key eklersen free tier'ı uzatmak için round-robin kullanılır.

Ücretsiz tier: Gemini 3.1 Flash Lite için günde 1500 istek. Tipik bir bölüm için ~3-5 batch istek = bir keyle günlük ~300 bölüm.

### OpenSubtitles (zorunlu, ücretsiz)

1. <https://opensubtitles.com/consumers> (önce hesap aç, sonra consumer oluştur)
2. "New consumer" → "Smart Subs TR" gibi bir isim ver
3. Key'i kopyala
4. Configure UI'da yapıştır

Ücretsiz tier: Günde 5-1000 indirme (rank'e göre). Çevrilmiş altyazılar cache'lenir, aynı bölüm bir kere indirilir.

## Deploy

### Render.com (önerilen, free tier)

1. Bu repo'yu GitHub'a push'la
2. <https://render.com> → "New" → "Web Service"
3. Repo'yu seç → Build command: `npm install` → Start command: `node src/server.js`
4. Environment Variables:
   - `BASE_URL=https://your-name.onrender.com` (Render URL'in)
5. Deploy
6. Tarayıcıda aç: `https://your-name.onrender.com/configure`

### Railway.app

1. <https://railway.app> → "Start a new project" → "Deploy from GitHub repo"
2. Repo'yu bağla
3. Environment Variables → `BASE_URL=https://your-app.up.railway.app`
4. Deploy

### Docker (kendi sunucuna)

```bash
docker build -t smart-subs-tr .
docker run -p 7050:7050 -e BASE_URL=https://your-domain.com smart-subs-tr
```

## Stremio'ya ekleme

### Desktop (kolay)

Configure UI'da "Install in Stremio" tıkla. Stremio açılır, "Install" tıkla.

### Mobile (iOS / Android / Omni)

1. Configure UI'da "Copy Manifest URL" tıkla
2. Stremio Mobile → Settings → Add-ons → "+" → URL yapıştır

## Mimari

```
Stremio client
    ↓ GET /{base64Config}/subtitles/series/tt1375666:1:3.json
[server.js]
    ↓ decode config from URL path
[addon.js handler]
    ↓ check cache (./cache/tt1375666_1_3_tr.srt)
    │  └─ HIT → return URL immediately
    ↓ MISS:
[opensubtitles.js]
    ↓ search → pick best → request download → fetch SRT
[srt-parser.js]
    ↓ parse blocks, preserve <i>, {\an8}, etc.
[gemini.js]
    ↓ chunk into 50-line batches
    ↓ Promise.all of 5 parallel calls
    ↓ rotate across user's Gemini keys
    ↓ retry on count-mismatch (3x exponential backoff)
[srt-parser.js]
    ↓ rebuild SRT with translated text + original timestamps
[cache.js]
    ↓ write to ./cache/
    ↓ return URL to Stremio
```

### Hedef yanıt süresi

| Bölüm uzunluğu | Batch sayısı | Süre (5 paralel) |
|----------------|--------------|-------------------|
| 300 satır      | 6            | ~6-10 sn         |
| 700 satır      | 14           | ~15-20 sn        |
| 1200 satır     | 24           | ~25-30 sn        |

Çok uzun bölümlerde (1500+ satır) Stremio 30sn timeout'unu aşma riski var. O zaman:
- Configure UI → Settings → `Parallel Batches` değerini 8'e çıkar (key'lerini tüketir ama daha hızlı)
- Veya birden fazla Gemini key ekle

## Yapı

```
smart-subs-tr/
├── src/
│   ├── server.js          # Express + routing
│   ├── addon.js           # Per-config handler factory
│   ├── manifest.js        # Manifest builders (configured / unconfigured)
│   ├── config.js          # Base64 encode/decode + validation
│   ├── opensubtitles.js   # OS API v1 client
│   ├── gemini.js          # Translation w/ rotation, retry, parallel
│   ├── srt-parser.js      # SRT parse/rebuild
│   ├── cache.js           # File-based cache
│   └── test/              # Unit tests (run with `npm run test:*`)
├── public/
│   └── configure.html     # Configuration UI
├── cache/                 # Translated SRTs (gitignored)
├── Dockerfile
├── package.json
└── .env.example
```

## Test

```bash
npm run test:srt       # SRT parser
npm run test:cache     # File cache
npm run test:config    # Config encode/decode
npm run test:gemini    # Gemini (live test: set GEMINI_API_KEY)
npm run test:opensub   # OpenSubtitles (live test: set OPENSUBTITLES_API_KEY)
```

## Bilinen sınırlamalar (V1)

- **Kitsu anime ID'leri henüz desteklenmiyor**: `kitsu:anime:...` IMDB mapping gerekli (Phase 2).
- **Subtitle source sadece OpenSubtitles**: SubSource, SubDL, Wyzie gibi diğer kaynaklar eklenebilir (Phase 2).
- **Tek AI provider**: Sadece Gemini. OpenAI, Anthropic, DeepL gibi alternatifler eklenebilir (Phase 2).
- **Cache TTL yok**: Cache manuel temizlenir (Phase 2'de cron eklenebilir).

## Lisans

MIT
