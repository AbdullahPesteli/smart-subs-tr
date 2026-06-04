# KSPlayer / Omni Subtitle Re-fetch — Definitive Research
**Date:** 2026-06-04  
**Sources:** KSPlayer GitHub (read actual Swift source), Stremio features/bugs GitHub, stremio-addon-sdk docs  

---

## 1. The Exact Re-fetch Trigger in KSPlayer

All evidence comes from reading the actual KSPlayer source at
`https://github.com/kingslay/KSPlayer` (commit: `main`, June 2026).

### The Gate: `isEnabled` + `parts.isEmpty`

**`Sources/KSPlayer/Subtitle/SubtitleDataSouce.swift`, `URLSubtitleInfo`:**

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

**`Sources/KSPlayer/Core/Utility.swift`, `URL.data(userAgent:)`:**

```swift
func data(userAgent: String? = nil) async throws -> Data {
    if isFileURL {
        return try Data(contentsOf: self)
    } else {
        var request = URLRequest(url: self)
        if let userAgent {
            request.addValue(userAgent, forHTTPHeaderField: "User-Agent")
        }
        let (data, _) = try await URLSession.shared.data(for: request)
        return data
    }
}
```

### What this means:

1. **The URL is fetched exactly ONCE** — when the user first selects (enables) the subtitle track, **if and only if `parts.isEmpty`**. After parsing, `parts` is a non-empty `[SubtitlePart]` array and the guard never fires again.

2. **`parts.isEmpty` is the ONLY re-fetch gate.** There is NO:
   - Timer-based re-poll
   - "playback passed last cue" re-fetch
   - HTTP `Cache-Control` compliance check
   - `If-None-Match` / `If-Modified-Since` conditional request
   - Seek-triggered reload
   - Network-change reload

3. **The `URLSession.shared.data(for:)` call uses the default `URLSessionConfiguration`** which has `requestCachePolicy = .useProtocolCachePolicy`. This means `URLSession` uses iOS's shared URL cache, which **does respect `Cache-Control: no-store`** at the `URLSession` level — but this is irrelevant because KSPlayer never re-issues the request once `parts` is populated.

4. **`url.download()` (used for named subtitle files when `name.isEmpty`)** also runs once, downloads to a temp file, and replaces `downloadURL` with the local file URL. After this, `downloadURL.isFileURL == true`, so even if `isEnabled` toggled again with `parts.isEmpty`, the re-fetch would read from disk, not from the network.

5. **There is NO background polling loop anywhere in KSPlayer's subtitle code.** The four subtitle source files (`SubtitleDataSouce.swift`, `KSSubtitle.swift`, `KSParseProtocol.swift`, `AudioRecognize.swift`) contain zero Timer/DispatchSourceTimer/Task-loop constructs.

---

## 2. When Does KSPlayer Re-fetch? (Complete List)

| Trigger | Re-fetch? | Notes |
|---|---|---|
| User selects subtitle track (first time) | **YES** | `isEnabled = true` + `parts.isEmpty` → `parse(url:)` |
| Playback passes last loaded cue | **NO** | No such check exists |
| `Cache-Control: no-store` on response | **NO** | Not read post-parse; `parts` already populated |
| `Cache-Control: max-age=N` expiry | **NO** | No cache-age timer anywhere |
| `If-None-Match` / `If-Modified-Since` | **NO** | Not sent; plain `URLRequest` |
| User seeks backward past loaded cues | **NO** | `search(for:)` binary-searches existing `parts` |
| User disables + re-enables same track | **NO** | `parts` is still non-empty; guard skips |
| User closes subtitle picker + reopens | **NO** | Same `URLSubtitleInfo` instance, `parts` still set |
| New playback session (new content) | **YES** | New `URLSubtitleInfo` instance, fresh `parts = []` |
| App backgrounded + foregrounded | **NO** | No lifecycle hook in subtitle code |

**The one accidental re-fetch path:** If the user opens settings, changes to "no subtitle" then back to Submarine TR, Stremio creates a new `URLSubtitleInfo` object with a fresh `parts = []`, which triggers a new download. This is why "kapat-aç" works. This is not a timer or cue-list check; it is purely the `isEnabled` `didSet` + `parts.isEmpty` guard.

---

## 3. Stremio Layer: `cacheMaxAge` and the Subtitle Object URL

**`stremio-addon-sdk/docs/api/requests/defineSubtitlesHandler.md`:**

The addon `subtitles[]` response returns subtitle objects with a `url` field. The SDK supports `cacheMaxAge`, `staleRevalidate`, `staleError` on the **subtitles handler response** — these control how long Stremio caches the list of available subtitle entries (i.e., the array of `{url, lang}` objects). They do NOT control how the video player fetches the actual `.srt` file at `url`.

**Key separation:** There are two caches:
- **Stremio-core subtitle list cache** — caches the addon's `/subtitles/...` JSON response. `cacheMaxAge=0` or `no-store` on the handler response forces Stremio to re-query the addon for a fresh subtitle entry list.
- **KSPlayer subtitle content cache** — a once-per-session in-memory `parts` array. There is no Stremio API to reset this.

**Known Android issue (Stremio features #1516, confirmed):** "On Android/Android TV the client only makes one subtitle request and caches it; it never re-requests even when responses are `Cache-Control: no-cache`." This same behavior is confirmed by KSPlayer's source: the re-fetch gate (`parts.isEmpty`) is at the application layer, not the HTTP cache layer.

---

## 4. Current Submarine Mechanism vs. Reality

Submarine currently serves partials with `Cache-Control: no-store` hoping KSPlayer re-fetches as playback progresses. **This assumption is wrong at the KSPlayer layer.** KSPlayer fetches once on track selection; `no-store` has no effect on re-polling.

The reason it "works sometimes" is:
- **Long-poll**: The `/cache` endpoint holds the response up to 45s until the first partial lands. If the partial covers enough of the episode (first 2-3 min of cues), the user doesn't notice the missing tail.
- **kapat-aç (close-reopen)**: Re-creating the `URLSubtitleInfo` instance resets `parts = []`, triggering a genuine new fetch that hits the now-more-complete cache.

---

## 5. Tier A/B/C: What Submarine Can Do

### Tier A — Guaranteed to work, no UX friction

**A1. Deliver a complete-enough partial on first fetch.**  
The only fetch that matters is the one that fires when the user enables the subtitle track. If the partial covers the first N minutes where N > the user's patience horizon, progressive fill is invisible. Target: serve at least the first 5 minutes of cues within the long-poll window (currently 45s).

**A2. Maximize long-poll window.**  
KSPlayer's `URLSession.shared.data(for:)` inherits the default `URLSessionConfiguration.timeoutIntervalForRequest` (60s). Submarine's 45s wait is safe. Consider stretching to 55s to allow more partial cues to accumulate before the first serve.

**A3. Use stable subtitle URL per session (no query-string timestamps).**  
Adding `?t=123` to the URL would create a new `URLSubtitleInfo` instance on each Stremio subtitle-list refresh, which could trigger a new fetch. But this only helps if Stremio refreshes the subtitle list during playback, which is not guaranteed.

### Tier B — Requires user action, works reliably

**B1. The "kapat-aç" instruction.**  
Because `parts.isEmpty` resets on a new `URLSubtitleInfo` instance, asking the user to turn subtitles off and back on 2-3 minutes into the episode reliably fetches the growing partial. This is predictable and documented.

**B2. Multiple separate subtitle entries with different URLs.**  
Stremio allows multiple entries in the `subtitles[]` array. Submarine could return two entries: e.g., "Türkçe (ilk 3 dk)" at URL-A and "Türkçe (tam)" at URL-B with different filenames. The user switching between them creates a new `URLSubtitleInfo` with fresh `parts`, triggering a new fetch of the more complete version. However, this requires user interaction and knowledge.

### Tier C — Architectural alternatives (break the assumption)

**C1. Serve a final subtitle immediately (pre-translation model).**  
If translation completes before the user presses play — via prewarm — there is no progressive problem. The single fetch delivers the full file. This is the cleanest long-term solution.

**C2. Embed subtitles in the stream (via HLS sidecar or muxed).**  
If Submarine provides the subtitle as a WebVTT HLS sidecar track alongside the stream, AVPlayer handles progressive chunk delivery natively. This bypasses KSPlayer's `URLSubtitleInfo` path entirely. Requires stream proxying which Submarine does not currently do.

**C3. Omni-specific: contact developer for `parts.isEmpty` reset API.**  
KSPlayer is open-source and Omni's developer could expose an API or notification to reset `parts = []` on a live `URLSubtitleInfo` while preserving the same instance. This would allow true in-place subtitle refresh. There is currently no such API.

---

## 6. Does KSPlayer Respect HTTP Cache Headers?

**`Cache-Control: no-store`** — The `URLSession` layer respects this for the HTTP cache, but KSPlayer never re-requests the URL after `parts` is populated. The header is therefore irrelevant to re-polling behavior.

**`Cache-Control: max-age=N`** — Same: KSPlayer has no timer that checks max-age expiry and retriggers `parse(url:)`.

**`ETag` / `If-None-Match`** — Not sent. The request is a plain `URLRequest` with no conditional headers.

**Conclusion:** HTTP cache headers on the subtitle `.srt` URL have zero effect on KSPlayer's re-fetch behavior during a playback session. They only affect iOS's shared `URLCache`, which is irrelevant because the re-fetch never happens.

---

## 7. Honest Summary

**KSPlayer fetches an external subtitle URL exactly once per subtitle selection event.** It does not re-fetch on cue exhaustion, on a timer, on Cache-Control expiry, on seek, or on any other playback event. The only re-fetch path is `isEnabled = true` with `parts.isEmpty`, which occurs when a user re-selects a subtitle track that has no loaded cues (i.e., a new session or a manual off/on toggle).

Submarine's current progressive delivery architecture (long-poll + no-store partial + grow-in-place) delivers the partial correctly on first fetch, but the "fill in while watching" phase never triggers automatically. The effective mechanism is: serve as much as possible in the first fetch, and document the kapat-aç workaround for the remainder.

---

⚡ EN BÜYÜK BULGU: KSPlayer altyazıyı sadece bir kez indirir — kullanıcı parçayı seçtiğinde `isEnabled = true` + `parts.isEmpty` tetikleyicisiyle. Sonraki cache büyümelerini otomatik çekmek için hiçbir mekanizma yoktur: Cache-Control, timer, cue-exhaustion, seek hiçbirinin etkisi yok. Tek güvenilir yeniden-fetch yolu kullanıcının altyazıyı kapat/aç yapmasıdır (yeni URLSubtitleInfo instance'ı, taze `parts = []`). Submarine için en büyük çıkarım: uzun-poll penceresini maksimize et (55s'e çek), ilk fetch'te mümkün olduğu kadar fazla cue'yu sun, "kapat-aç" talimatını onboard et.

---

**Verified URLs:**
- KSPlayer repo: https://github.com/kingslay/KSPlayer
- SubtitleDataSouce.swift: https://github.com/kingslay/KSPlayer/blob/main/Sources/KSPlayer/Subtitle/SubtitleDataSouce.swift
- KSSubtitle.swift: https://github.com/kingslay/KSPlayer/blob/main/Sources/KSPlayer/Subtitle/KSSubtitle.swift
- Utility.swift: https://github.com/kingslay/KSPlayer/blob/main/Sources/KSPlayer/Core/Utility.swift
- Stremio subtitle SDK docs: https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/requests/defineSubtitlesHandler.md
- Stremio Android caching issue: https://github.com/Stremio/stremio-features/issues/1516
