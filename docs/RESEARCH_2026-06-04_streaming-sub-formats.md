# KSPlayer Canlı/Güncellenebilir Altyazı Format Araştırması
**Tarih:** 2026-06-04  
**Soru:** KSPlayer'da herhangi bir altyazı formatı veya teslim yöntemi otomatik yenileme/polling davranışı tetikliyor mu?

---

## Kaynak Doğrulama

Okunan dosyalar (tamamı `github.com/kingslay/KSPlayer` main branch, `gh api` ile doğrudan çekildi):

- `Sources/KSPlayer/Subtitle/SubtitleDataSouce.swift`
- `Sources/KSPlayer/Subtitle/KSSubtitle.swift`
- `Sources/KSPlayer/Subtitle/KSParseProtocol.swift`
- `Sources/KSPlayer/AVPlayer/KSAVPlayer.swift`
- `Sources/KSPlayer/AVPlayer/KSVideoPlayer.swift`
- `Sources/KSPlayer/MEPlayer/MEPlayerItem.swift`
- `Sources/KSPlayer/MEPlayer/EmbedDataSouce.swift`
- `Sources/KSPlayer/AVPlayer/KSOptions.swift`

---

## Bulgular

### 1. Desteklenen Altyazı Formatları

`KSParseProtocol.swift` kaynak kodu, desteklenen altyazı ayrıştırıcılarını şöyle listeler:

```swift
static var subtitleParses: [KSParseProtocol] = [AssParse(), VTTParse(), SrtParse()]
```

Desteklenen formatlar: **ASS/SSA**, **WebVTT (.vtt)**, **SRT (.srt)**.  
Başka hiçbir format desteklenmiyor. M3U8/HLS altyazı playlist formatı bu listede yok.

### 2. URL Altyazı Yükleme — Kesinlikle Bir Kere, Hiç Yenileme Yok

`SubtitleDataSouce.swift` içinde `URLSubtitleInfo.isEnabled.didSet`:

```swift
public var isEnabled: Bool = false {
    didSet {
        if isEnabled, parts.isEmpty {
            Task {
                try? await parse(url: downloadURL, userAgent: userAgent)
            }
        }
    }
}
```

Bu kod yalnızca `isEnabled == true` VE `parts.isEmpty` koşulunda tetiklenir. `parts` bir kere doldurulduktan sonra bu blok bir daha çalışmaz. `parse(url:)` metodu (`KSSubtitle.swift`) tek bir `URLSession` isteği açar, tüm veriyi okur, hafızaya yükler ve durur. Timer, seek, EOF, önbellek süresi, ağ değişikliği hiçbir şey yeniden fetch tetiklemez.

### 3. WebVTT — Load-Once, Canlı Değil

WebVTT tam destekleniyor (`VTTParse` sınıfı mevcut). Ancak KSPlayer WebVTT'yi diğer formatlarla tamamen aynı kod yoluyla işler: `parse(data:)` ile tek seferlik hafıza parse'ı. WebVTT'ye özgü "segmented/live WebVTT", `X-TIMESTAMP-MAP` veya `EXT-X-TARGETDURATION` gibi kavramları KSPlayer HIÇBIR ŞEKİLDE işlemiyor. Hangi format gönderilirse gönderilsin, URL bir kez çekilir.

### 4. HLS Altyazı Rendition'ları (EXT-X-MEDIA TYPE=SUBTITLES)

KSPlayer hem AVPlayer tabanlı (`KSAVPlayer`) hem FFmpeg tabanlı (`KSMEPlayer`) backend kullanıyor:

**KSAVPlayer (AVPlayer tabanlı):**  
`KSAVPlayer.swift`:
```swift
public var subtitleDataSouce: SubtitleDataSouce? { nil }
```
KSAVPlayer için `subtitleDataSouce` her zaman `nil` döner. AVPlayer'ın dahili HLS subtitle rendition desteği (`AVMediaCharacteristic.legible`) KSPlayer tarafından kullanıcıya expose edilmiyor; KSPlayer bu altyazıları `URLSubtitleInfo` sistemi dışında tutmuyor ve KSVideoPlayer'a aktarmıyor.

**KSMEPlayer (FFmpeg tabanlı):**  
`EmbedDataSouce.swift` gösteriyor ki `KSMEPlayer` yalnızca video container'ın içine gömülü altyazı stream'lerini (`FFmpegAssetTrack`) `SubtitleInfo` olarak expose ediyor. Bunlar FFmpeg'in `avformat_open_input` ile bir kez okuduğu stream'ler — HLS subtitle playlist segmentleri değil. FFmpeg "live" HLS stream'lerinde segmentleri kendi içinde yönetir ancak KSPlayer'ın altyazı katmanı bu mekanizmayı bypass ederek yalnızca başlangıçta keşfedilen track'leri listeler.

**Sonuç:** KSPlayer ne `KSAVPlayer` ne de `KSMEPlayer` backend'inde HLS EXT-X-MEDIA TYPE=SUBTITLES rendition'larını bağımsız polling eden ayrı bir mekanizma olarak işlemiyor.

### 5. Stremio Subtitle URL Kontratı

Stremio addon SDK'sı yalnızca `{ id, url, lang }` alıyor; `url` bir "subtitle file URL" olmalı. `.m3u8` uzantısının reddedileceğine dair açık bir kural yok ancak Stremio'nun iOS streaming server'ı bu URL'yi doğrudan KSPlayer'ın `URLSubtitleInfo.downloadURL` alanına iletiyor ve KSPlayer bunu bir altyazı dosyası olarak parse etmeye çalışıyor. M3U8 içeriği `VTTParse`, `SrtParse` veya `AssParse` tarafından parse edilemeyeceği için hata verecek ve altyazı gösterilmeyecek.

---

## Sonuç

⚡ **EN BÜYÜK BULGU:** KSPlayer'ın tüm bağımsız altyazı URL kod yolu — format fark etmeksizin (SRT, VTT, ASS) — kesinlikle tek seferlik yükleme modelidir. Herhangi bir format veya URL şeması kullanıcı altyazıyı seçtiğinde bir kere fetch edilir ve sonuç `parts` dizisine yazılır; bu diziye bir kez yazıldıktan sonra hiçbir timer, seek, EOF veya playlist mekanizması yeniden fetch tetikleyemez. HLS altyazı rendition'ları da mevcut mimaride bu yolu bypass edemiyor çünkü KSAVPlayer `subtitleDataSouce = nil` döndürüyor.

**Submarine için pratik yorum:**

| Yaklaşım | Sonuç |
|---|---|
| Standart SRT/VTT URL (tek seferlik) | Evet çalışır, ama progressive değil — ya tamamını bekle ya da placeholder ver |
| Segmented/live WebVTT URL | Çalışmaz — KSPlayer tek fetch yapar, segment listesini okumaz |
| HLS EXT-X-MEDIA SUBTITLES m3u8 | Çalışmaz — KSPlayer'a bağımsız altyazı URL olarak verilirse parse hatası; video stream'ine gömülüyse KSPlayer expose etmiyor |
| Chunked/streaming HTTP response (Transfer-Encoding: chunked) | Çalışmaz — `URLSession.data(for:)` response tamamlanana kadar bekler |

**Tek gerçekçi çözüm:** KSPlayer'ı "canlı" yapmanın yolu yoktur. Submarine'in mevcut "önce placeholder, sonra tam çeviri" yaklaşımı (yani kullanıcı altyazıyı kapatıp açtığında yeniden fetch) bu kısıt içinde yapılabilecek en iyi şeydir. Gerçek progressive delivery için Omni uygulamasının kendisine `URLSubtitleInfo.parts`'ı dışarıdan güncelleyebilen özel bir API açması gerekirdi — bu ise üçüncü taraf bir değişiklik gerektirir.
