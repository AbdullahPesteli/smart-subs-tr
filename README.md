# SmartSubs TR

Stremio için yapay zeka destekli Türkçe altyazı eklentisi.
Mobil-öncelikli, tek istekte tam çeviri.

[![Version](https://img.shields.io/badge/version-1.1.0-blue)](https://github.com/AbdullahPesteli/smart-subs-tr/releases)
[![Stremio](https://img.shields.io/badge/Stremio-addon-7B2CBF)](https://www.stremio.com)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

---

## Özet

SmartSubs TR, Stremio addon protokolüne uygun şekilde film ve dizilere otomatik Türkçe altyazı üretir. Tasarım odağı **mobil clientlerin tek-istek beklentisi**: iOS Stremio, Omni ve diğer mobil oynatıcılar arka plan reload ya da placeholder pattern'ini desteklemez. SmartSubs TR her isteği tek seferde tam SRT ile yanıtlar.

## Mimari Tercihler

### Senkron çeviri penceresi
Stremio'nun 30 saniyelik istek timeout'unun içine girecek şekilde, addon isteği çeviri tamamlanana kadar açık tutar (~15–25 sn). Geri dönüşte tam, oynatıcıya hazır SRT dosyası verilir. Client tarafında ek bir reload, polling ya da prefetch davranışı gerektirmez.

### Batch + paralel pipeline
Kaynak SRT 50 satırlık batch'lere bölünür ve varsayılan 5 paralel istekle çevrilir. 1200 satırlık bir bölüm yaklaşık 25 saniyede tamamlanır. Çeviri sağlayıcı multi-key rotation ile free-tier limitleri arasında otomatik geçiş yapar.

### Çoklu sağlayıcı, akıllı fallback
On çeviri ve dört altyazı sağlayıcısı entegre — kullanıcı her biri için öncelik sırası ve fallback chain'i tanımlar. Bir sağlayıcı çökse pipeline aynı request içinde bir sonrakine düşer; istek başarısız olmaz.

### Stateless deploy
API key'leri install URL'sinin içinde base64 kodlu olarak taşınır. Sunucu kalıcı durum tutmaz; container restart, deploy ya da migrate edilse install URL'leri çalışmaya devam eder. Ücretsiz host tier'larındaki cold-start davranışı tamamen şeffaftır.

### Cache + concurrent-request de-duplication
Çevrilmiş SRT'ler dosya cache'inde tutulur. Aynı bölüm için eşzamanlı gelen birden fazla istek tek çeviri sürecine birleştirilir — hepsi aynı sonucu paylaşır, çift çalışma olmaz.

## Özellik Listesi

- 10 çeviri sağlayıcısı, 4 altyazı kaynağı, dinamik fallback chain
- Token mode (AES-256-GCM şifreli, sunucu-tarafı opaque token) ve base64 mode (stateless) — kullanıcı seçer
- Multi-key rotation (Gemini, OpenAI, Anthropic, vd. için round-robin)
- Honorific koruma (Japonca: `-san`, `-kun`, `senpai`, `sensei`)
- Dual-language çıkış (orijinal + çeviri yan yana, dil öğrenmek için)
- HMAC-imzalı cache URL'leri (enumeration koruması)
- SSRF savunması (host allowlist + private IP block + DNS rebinding mitigasyonu)
- Rate-limiting (token brute-force ve test-provider abuse koruması)
- Atomik dosya yazımı (concurrent translation race koruması)
- Anime desteği (Kitsu → IMDB mapping)
- UTF-16 BOM, Windows-1254, ISO-8859-9 kaynak charset otomatik tespiti
- WCAG-uyumlu konfigürasyon arayüzü
- Otomatik versioning + build SHA görünür footer

## Kurulum

### Hazır deploy kullanmak

Stremio'da install URL: `https://smart-subs-tr.onrender.com/manifest.json`
Konfigürasyon: `https://smart-subs-tr.onrender.com/configure`

### Self-host (Docker)

```bash
docker build -t smart-subs-tr .
docker run -p 7050:7050 -e BASE_URL=https://your-domain.com smart-subs-tr
```

### Self-host (Node)

```bash
npm install
npm start
# → http://localhost:7050/configure
```

### Deploy hedefleri

| Platform | Plan | Cold-start | Önerilen mode |
|---|---|---|---|
| Render | Free | ~30 sn | base64 (stateless) |
| Render | Starter | – | token (persistent disk) |
| Railway | Trial / Hobby | – | token |
| Fly.io | Free | – | token (persistent volume) |
| Docker (kendi sunucusu) | – | – | token |

## API

```
GET  /manifest.json                       Stremio manifest (unconfigured)
GET  /:cfg/manifest.json                  Stremio manifest (configured)
GET  /:cfg/subtitles/:type/:id.json       Altyazı resource handler
GET  /cache/:file.srt?sig=:hmac           Çevrilmiş SRT (HMAC-imzalı URL)
POST /api/encode                          Config → install URL
POST /api/test-provider                   Sağlayıcı key probe'u (rate-limited)
GET  /api/cache/list                      Cache içeriği (debugging)
POST /api/cache/clear                     Cache toplu temizle
POST /api/cache/invalidate                Tek bölüm cache invalidate
GET  /api/version                         Build info (version, commit, bootTime)
GET  /configure                           Konfigürasyon UI'ı
GET  /:cfg/configure                      Konfigürasyon UI'ı (pre-fill)
```

## Yapı

```
smart-subs-tr/
├── src/
│   ├── server.js              Express + routing + boot
│   ├── addon.js               Per-config Stremio handler factory
│   ├── manifest.js            Manifest builders (configured / unconfigured)
│   ├── config.js              Base64url encode/decode + validation
│   ├── secret-store.js        AES-256-GCM token store + HMAC signer
│   ├── safe-fetch.js          SSRF-defended HTTP client
│   ├── srt-parser.js          SRT parse/rebuild (timing-preserving)
│   ├── cache.js               File cache + atomic writes
│   ├── translation/
│   │   ├── common.js          Dispatcher + artifact scrubbing
│   │   ├── gemini.js          Google Gemini adapter
│   │   ├── openai.js          OpenAI adapter
│   │   ├── anthropic.js       Anthropic Claude adapter
│   │   ├── deepl.js           DeepL adapter
│   │   ├── cloudflare.js      Cloudflare Workers AI adapter
│   │   ├── gtranslate.js      Google Translate (keyless free)
│   │   └── …                  Toplam 10 sağlayıcı
│   ├── subtitle/
│   │   ├── opensubtitles.js   OpenSubtitles V1 + V3 proxy
│   │   ├── wyzie.js           Aggregator (OS, SubF2M, Podnapisi, vd.)
│   │   ├── subdl.js           SubDL API v1
│   │   ├── jimaku.js          Jimaku (Anime, Japanese source)
│   │   └── decode.js          Charset tespit + UTF-8'e çevirim
│   └── test/                  Unit + integration test'ler
├── public/
│   └── configure.html         Konfigürasyon UI (WCAG, encrypted LocalStorage)
├── Dockerfile
├── package.json
└── .env.example
```

## Test

```bash
npm run test:srt          # SRT parser
npm run test:cache        # File cache
npm run test:config       # Config codec
npm run test:translation  # Translation pipeline (mock)
npm run test:e2e          # End-to-end (live keys gerekli)
```

## Sürüm

Çalışan sürümü görmek için: `/api/version` veya konfigürasyon panelinin alt çubuğu.

```json
{
  "version": "1.1.0",
  "commit": "abc1234",
  "bootTime": "2026-05-21T19:24:51Z",
  "repo": "https://github.com/AbdullahPesteli/smart-subs-tr"
}
```

## Lisans

MIT
