'use strict'

// AnimeTosho — https://animetosho.org
// Keyless anime subtitle provider. AnimeTosho indexes EVERY release from
// Nyaa/AniDex and stores the ATTACHED subtitle files from each MKV — so a
// SubsPlease/Erai-raws/Judas episode has its .ass English track available
// as a ~20KB XZ-compressed file WITHOUT downloading the MKV.
//
// Strategy:
//   1. Resolve IMDB id → anidbId via anime-id-map (O(1), no network)
//   2. Query feed.animetosho.org/json?aid={anidbId}&q=[SubsPlease]&limit=100
//      Filter releases to single-episode MKV matching the requested episode
//   3. Fetch the release's view page HTML, regex out the _track*.eng.ass.xz URL
//   4. Download the .xz, decompress via xz-decompress (WASM, no native deps)
//   5. Convert ASS → SRT via the existing convertAssToSrt
//
// Keyless: no API key needed. Skips fast for non-anime or when no anidbId.
// Only queries for sourceLang en/ja (AnimeTosho indexes English fan-sub tracks).

const { safeFetch } = require('../safe-fetch')
const { convertAssToSrt } = require('../srt-parser')
const { resolve: resolveAnimeId } = require('../anime-id-map')

const FEED_BASE = 'https://feed.animetosho.org'
const VIEW_BASE = 'https://animetosho.org'

// XZ decompression via xz-decompress (pure WASM, no native code).
// Node 18+ provides the WHATWG ReadableStream (stream/web) needed by this lib.
// The library is NOT in package.json by default — if absent we fall back to
// the system xz binary via child_process (present on Render's Debian image and
// on most developer machines).
async function decompressXz(buf) {
  // Try pure-JS WASM path first
  try {
    const { XzReadableStream } = require('xz-decompress')
    const { ReadableStream } = require('stream/web')
    const inputStream = new ReadableStream({
      start(controller) { controller.enqueue(buf); controller.close() }
    })
    const decompressor = new XzReadableStream(inputStream)
    const reader = decompressor.getReader()
    const chunks = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
    return Buffer.concat(chunks)
  } catch (wasmErr) {
    // WASM path failed (module not installed or unsupported runtime).
    // Fall back to system xz binary via child_process spawn.
    // Note: execFile with `input` option does NOT reliably pass stdin to xz
    // on all platforms; we use spawn + stdin.write/end instead.
    const { spawn } = require('child_process')
    return await new Promise((resolve, reject) => {
      const proc = spawn('xz', ['-d', '--stdout'], { stdio: ['pipe', 'pipe', 'pipe'] })
      const outChunks = []
      const errChunks = []
      proc.stdout.on('data', c => outChunks.push(c))
      proc.stderr.on('data', d => errChunks.push(d))
      proc.on('close', code => {
        if (code !== 0) {
          const stderr = Buffer.concat(errChunks).toString('utf8').slice(0, 200)
          reject(new Error(`XZ decompression failed (WASM: ${wasmErr.message}; xz exit ${code}: ${stderr})`))
        } else {
          resolve(Buffer.concat(outChunks))
        }
      })
      proc.on('error', err => reject(new Error(`XZ spawn failed (WASM: ${wasmErr.message}; ${err.message})`)))
      proc.stdin.write(buf)
      proc.stdin.end()
    })
  }
}

// Extract the _track*.eng.ass.xz URL from the AnimeTosho view page HTML.
// AnimeTosho stores individual language tracks at:
//   https://animetosho.org/storage/attach/{8hex}/{title}_track{N}.{lang}.ass.xz
// We prefer English (eng) track; fall back to the first .ass.xz if none.
function extractXzUrl(html) {
  // Primary: English ASS track
  const engMatch = html.match(/https:\/\/[^"<>\s]*_track\d+\.eng\.ass\.xz/i)
  if (engMatch) return engMatch[0]
  // Fallback: any ASS XZ track
  const anyMatch = html.match(/https:\/\/[^"<>\s]*_track\d+\.[a-z]+\.ass\.xz/i)
  if (anyMatch) return anyMatch[0]
  return null
}

// Audit 2026-07-02 (finding C6): the view page can list MULTIPLE
// .eng.ass.xz tracks — a dual-audio release commonly has a "Signs & Songs"
// track PLUS the full-dialogue track. extractXzUrl (above) takes the FIRST
// regex match unconditionally, which is release-HTML-order-dependent and
// can land on the signs-only track (~30-50 lines) instead of the real
// dialogue (300+ lines). This returns ALL eng candidates (deduped, English
// preferred) so the caller can download each (~10-50KB, cheap) and keep
// the one with the most actual dialogue.
function extractXzCandidates(html) {
  const engMatches = [...new Set((html.match(/https:\/\/[^"<>\s]*_track\d+\.eng\.ass\.xz/gi) || []))]
  if (engMatches.length > 0) return engMatches
  const anyMatches = [...new Set((html.match(/https:\/\/[^"<>\s]*_track\d+\.[a-z]+\.ass\.xz/gi) || []))]
  return anyMatches
}

// Parse an episode number from a release title. SubsPlease/Erai-raws patterns:
//   "[SubsPlease] Show - 01 (1080p)"  → 1
//   "[SubsPlease] Show - 01v2 (1080p)" → 1
//   "Show S02 - 05 (720p)"            → 5
function parseTitleEpisode(title) {
  if (!title) return null
  // Match "- {number}" pattern (fansub episode separator)
  const m = title.match(/-\s*(\d{1,4})(?:v\d)?\s*(?:\(|\[)/)
  return m ? parseInt(m[1], 10) : null
}

// Check if a release is a single MKV episode (not a batch/pack).
// Batches have patterns like "(01-25)", "(01~24)", "Batch", "Complete".
function isSingleEpisode(title) {
  if (!title) return false
  if (/batch|complete|\d+-\d+|\d+~\d+/i.test(title)) return false
  if (/\(\d+-\d+\)/i.test(title)) return false
  return true
}

// Cache resolved show names from Cinemeta (imdbId → title)
const TITLE_CACHE = new Map()

async function getShowTitle(imdbId, timeoutMs) {
  if (TITLE_CACHE.has(imdbId)) return TITLE_CACHE.get(imdbId)
  try {
    const res = await safeFetch(
      `https://v3-cinemeta.strem.io/meta/series/${encodeURIComponent(imdbId)}.json`,
      { headers: { 'Accept': 'application/json' } },
      { provider: 'cinemeta', timeoutMs: Math.min(timeoutMs, 8000), allowAnyPublicHost: true }
    )
    if (!res.ok) return null
    const json = await res.json()
    const name = json.meta?.name || null
    if (name) TITLE_CACHE.set(imdbId, name)
    return name
  } catch (_) { return null }
}

// Core subtitle search + fetch.
async function fetchSubtitle({ state, type, imdbId, season, episode, sourceLang }) {
  // Anime only: skip movies and non-anime types when we have no anidbId.
  // AnimeTosho covers everything on Nyaa, but our IMDB→AniDB map only has anime.
  if (!imdbId) return null

  // Only useful for Japanese-sourced (English fansub) or explicit English request
  const lang = (sourceLang || 'en').toLowerCase()
  if (lang !== 'en' && lang !== 'ja') return null

  const timeoutMs = state?.providerTimeoutMs || 20_000

  try {
    // Step 1: Resolve IMDB → AniDB anime ID from local map (zero network cost)
    const animeEntry = resolveAnimeId('imdb', imdbId)
    if (!animeEntry?.anidbId) {
      // Not in the anime map → not an anime we can look up by AniDB ID.
      // Don't attempt AnimeTosho (it's anime-only).
      return null
    }
    const anidbId = animeEntry.anidbId

    // Derive the episode number to search for.
    // Anime series on Stremio use absolute episode numbering (e.g. season=1
    // episode=25 might be ep 25 of the overall run, not season-relative).
    // We use the passed episode number directly — it should be absolute for
    // Stremio's Cinemeta anime entries.
    const epNum = Number(episode)
    if (!epNum || isNaN(epNum)) return null

    // Step 2: Query AnimeTosho feed for this anime's releases
    // Prefer SubsPlease (most consistent .ass attach track, Crunchyroll-synced)
    // then Erai-raws as fallback (multiple language tracks).
    const PREFERRED_GROUPS = ['[SubsPlease]', '[Erai-raws]']
    let feedEntry = null

    for (const group of PREFERRED_GROUPS) {
      const q = encodeURIComponent(`${group}`)
      const feedUrl = `${FEED_BASE}/json?aid=${anidbId}&q=${q}&limit=100`
      const feedRes = await safeFetch(feedUrl, {
        headers: { 'Accept': 'application/json', 'User-Agent': 'SmartSubsTR/1.2.0' }
      }, { provider: 'animetosho', timeoutMs })
      if (!feedRes.ok) continue
      const entries = await feedRes.json()
      if (!Array.isArray(entries)) continue

      // Filter: single-episode MKV releases matching our target episode
      const candidates = entries.filter(e => {
        if (!isSingleEpisode(e.title || '')) return false
        if (!/\.mkv/i.test(e.title || '')) return false
        // Prefer 1080p, accept any resolution
        const epInTitle = parseTitleEpisode(e.title || '')
        return epInTitle === epNum
      })

      // Prefer 1080p > 720p > anything else
      candidates.sort((a, b) => {
        const score = t => /1080p/i.test(t) ? 2 : /720p/i.test(t) ? 1 : 0
        return score(b.title || '') - score(a.title || '')
      })

      if (candidates.length > 0) {
        feedEntry = candidates[0]
        break
      }
    }

    // If preferred groups found nothing, try a broader search by episode pattern
    if (!feedEntry) {
      const feedUrl = `${FEED_BASE}/json?aid=${anidbId}&limit=100`
      const feedRes = await safeFetch(feedUrl, {
        headers: { 'Accept': 'application/json', 'User-Agent': 'SmartSubsTR/1.2.0' }
      }, { provider: 'animetosho', timeoutMs })
      if (feedRes.ok) {
        const entries = await feedRes.json()
        if (Array.isArray(entries)) {
          const candidates = entries.filter(e => {
            if (!isSingleEpisode(e.title || '')) return false
            if (!/\.mkv/i.test(e.title || '')) return false
            const epInTitle = parseTitleEpisode(e.title || '')
            return epInTitle === epNum
          })
          candidates.sort((a, b) => {
            const score = t => /1080p/i.test(t) ? 2 : /720p/i.test(t) ? 1 : 0
            return score(b.title || '') - score(a.title || '')
          })
          if (candidates.length > 0) feedEntry = candidates[0]
        }
      }
    }

    if (!feedEntry) {
      console.log(`[ANIMETOSHO] No episode ${epNum} release found for anidbId=${anidbId} (imdb=${imdbId})`)
      return null
    }

    console.log(`[ANIMETOSHO] Found release: ${feedEntry.title?.slice(0, 80)} (id=${feedEntry.id})`)

    // Step 3: Fetch the view page and extract the .xz attach URL
    const viewUrl = feedEntry.link
    if (!viewUrl) return null

    const viewRes = await safeFetch(viewUrl, {
      headers: { 'User-Agent': 'SmartSubsTR/1.2.0' }
    }, { provider: 'animetosho', timeoutMs, allowAnyPublicHost: true })
    if (!viewRes.ok) throw new Error(`View page HTTP ${viewRes.status}`)
    const html = await viewRes.text()

    const xzUrl = extractXzUrl(html)
    if (!xzUrl) {
      console.log(`[ANIMETOSHO] No .ass.xz attach found for ${feedEntry.title?.slice(0, 60)}`)
      return null
    }
    console.log(`[ANIMETOSHO] Attach URL: ${xzUrl.slice(-60)}`)

    // Step 4: Download the .xz file (typically 10–50KB)
    const xzRes = await safeFetch(xzUrl, {
      headers: { 'User-Agent': 'SmartSubsTR/1.2.0' }
    }, { provider: 'animetosho', timeoutMs, allowAnyPublicHost: true })
    if (!xzRes.ok) throw new Error(`XZ download HTTP ${xzRes.status}`)
    const xzBuf = await xzRes.buffer()
    console.log(`[ANIMETOSHO] Downloaded ${xzBuf.length} bytes XZ`)

    // Step 5: Decompress and convert
    const assBuf = await decompressXz(xzBuf)
    const assText = assBuf.toString('utf8')
    // convertAssToSrt strips override tags, karaoke, signs-only — idempotent on .srt
    const srtText = convertAssToSrt(assText)

    return {
      srtText,
      language: 'en',
      source: 'animetosho',
      meta: {
        anidbId,
        toshoId: feedEntry.id,
        title: feedEntry.title,
        xzUrl,
      },
    }
  } catch (err) {
    console.warn(`[ANIMETOSHO] fetch failed: ${err.message}`)
    return null
  }
}

// === btih-first lookup — the zero-download embedded-sub path ===
// When we know the EXACT torrent the user is playing (infohash from the stream
// probe), skip ALL fuzzy matching: AnimeTosho indexes every Nyaa release and
// server-side-extracts each MKV's embedded subtitle tracks. One ~10KB download
// gets the file's OWN subtitle — perfectly synced by construction (same mux),
// official-quality (B-Global/CR rips) — no MKV download, no ffmpeg, no off-box
// worker. Proven live on the 105-stream B-Global Spy×Family file that defeated
// ffmpeg: btih → view _.n{nyaa_id} → _track3.eng.ass.xz (10KB, 440 dialogues).
// Audit 2026-07-02 (finding E6): fire-and-forget metric bump — never
// throws, never awaited by callers.
function bumpAT(name) { try { require('../error-log').bump(name) } catch (_) {} }

async function fetchRawByInfoHash({ infoHash, timeoutMs = 20_000 }) {
  const hash = String(infoHash || '').toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(hash)) return null
  bumpAT('animetosho_btih_attempt')
  try {
    const res = await safeFetch(`${FEED_BASE}/json?show=torrent&btih=${hash}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'SmartSubsTR/1.2.0' },
    }, { provider: 'animetosho', timeoutMs })
    // Audit 2026-07-02 (finding E6): the three !ok checkpoints below used
    // to return null with ZERO trace — a real HTTP-level failure (AnimeTosho
    // rate-limiting/blocking Render's shared IP) looked IDENTICAL to "this
    // release genuinely has no subs", pushing every request down the
    // expensive RD-download/ffmpeg/worker path with no signal that btih
    // itself was the thing failing.
    if (!res.ok) { console.warn(`[ANIMETOSHO] btih feed HTTP ${res.status}`); bumpAT('animetosho_http_fail'); return null }
    const t = await res.json().catch(() => null)
    if (!t || t.deleted) return null
    // Fast-skip when AnimeTosho extracted no subtitle attachments for this release.
    const files = Array.isArray(t.files) ? t.files : []
    const hasSubs = files.some(f => {
      let att = f?.attachments
      if (typeof att === 'string') { try { att = JSON.parse(att) } catch (_) { att = null } }
      return Array.isArray(att) && att.some(a => a?.type === 'subtitle')
    })
    if (!hasSubs) return null
    // The view URL routes on the numeric suffix; the slug part is cosmetic
    // (verified live: /view/_.n1545920 returns the full page).
    const viewUrl = t.tosho_id ? `${VIEW_BASE}/view/_.${t.tosho_id}`
      : t.nyaa_id ? `${VIEW_BASE}/view/_.n${t.nyaa_id}`
        : null
    if (!viewUrl) return null
    const viewRes = await safeFetch(viewUrl, {
      headers: { 'User-Agent': 'SmartSubsTR/1.2.0' },
    }, { provider: 'animetosho', timeoutMs, allowAnyPublicHost: true })
    if (!viewRes.ok) { console.warn(`[ANIMETOSHO] btih view page HTTP ${viewRes.status}`); bumpAT('animetosho_http_fail'); return null }
    const xzCandidates = extractXzCandidates(await viewRes.text())
    if (xzCandidates.length === 0) return null
    // Audit 2026-07-02 (finding C6): try up to 3 candidates, keep the one
    // with the most Dialogue: lines — see extractXzCandidates above. When
    // there's only one candidate (the common case) this costs nothing
    // extra over the old single-download path.
    let best = null
    for (const xzUrl of xzCandidates.slice(0, 3)) {
      try {
        const xzRes = await safeFetch(xzUrl, {
          headers: { 'User-Agent': 'SmartSubsTR/1.2.0' },
        }, { provider: 'animetosho', timeoutMs, allowAnyPublicHost: true })
        if (!xzRes.ok) { console.warn(`[ANIMETOSHO] btih xz download HTTP ${xzRes.status}`); bumpAT('animetosho_http_fail'); continue }
        const assText = (await decompressXz(await xzRes.buffer())).toString('utf8')
        const dialogueCount = (assText.match(/^Dialogue:/gm) || []).length
        if (!best || dialogueCount > best.dialogueCount) best = { assText, xzUrl, dialogueCount }
      } catch (_) { continue }
    }
    if (!best || !/Dialogue:|-->/m.test(best.assText)) return null
    const langM = best.xzUrl.match(/_track\d+\.([a-z]{2,3})\.ass\.xz/i)
    return { assText: best.assText, srtText: convertAssToSrt(best.assText), lang: langM ? langM[1] : 'eng', title: t.title || null, xzUrl: best.xzUrl }
  } catch (err) {
    console.warn(`[ANIMETOSHO] btih fetch failed: ${err.message}`)
    return null
  }
}

// === title+episode fallback — the zero-download path for BATCHES + wrong-aid ===
// btih (fetchRawByInfoHash) only works when the EXACT playing infohash is a
// single-episode Nyaa release. It MISSES when:
//   • the user plays from a season-pack BATCH ([SubsPlease] Show (01-25) [Batch])
//     — AnimeTosho stores per-track subs only for single-episode releases, so the
//     batch torrent record has 0 subtitle attachments;
//   • the infohash isn't Nyaa-indexed at all (some other tracker / RD re-cache).
// In BOTH cases the matching SINGLE-episode SubsPlease/Erai-raws release IS on
// AnimeTosho with subs — under a DIFFERENT infohash. We find it by a plain
// title+episode FULL-TEXT search (deliberately NOT by aid: the IMDB→AniDB map is
// frequently a different cour's aid — proven live: Spy x Family absolute ep 16 is
// indexed under aid 17061, but our map resolves tt13706018 → aid 18677, so the
// aid-keyed fetchSubtitle found nothing). Then reuse the proven btih extraction on
// the found release's hash. Same fansub group → same broadcast timing → effectively
// perfect-sync for that episode.
async function fetchRawByImdbEpisode({ imdbId, episode, season, sourceLang, timeoutMs = 20_000 }) {
  if (!imdbId) return null
  // Anime-only, and cheap for non-anime: O(1) local map lookup, zero network.
  if (!resolveAnimeId('imdb', imdbId)?.anidbId) return null
  const lang = (sourceLang || 'en').toLowerCase()
  if (lang !== 'en' && lang !== 'ja') return null
  const epNum = Number(episode)
  if (!epNum || isNaN(epNum)) return null
  // Audit 2026-07-02 (finding C2): this search is season-BLIND — it queries
  // by title+episode-number only, so for a multi-season anime, season 2's
  // episode 1 search ("Show - 01") can just as easily match season 1's
  // episode 1 release (both are commonly indexed with the same "- 01"
  // suffix; Cinemeta's `title` field rarely carries a season marker for us
  // to disambiguate on). A live-caught wrong match here gets cached with
  // a "perfect-sync" label, which is worse than no match — the user gets
  // a confidently-wrong subtitle instead of a visible placeholder. Rather
  // than guess at season-marker parsing (fragile: "S2"/"2nd Season"/"Part
  // 2" all appear in the wild, inconsistently), season 2+ requests skip
  // this fallback entirely; season 1 (the overwhelmingly common case, and
  // the one the original batch-playback bug report was about) is
  // unaffected.
  if (Number.isFinite(Number(season)) && Number(season) > 1) {
    console.log(`[ANIMETOSHO] title+ep fallback skipped for S${season}E${epNum} — season-blind search would risk matching a different season's episode`)
    return null
  }
  const title = await getShowTitle(imdbId, timeoutMs)
  if (!title) return null
  // Normalize for AnimeTosho full-text search: SubsPlease titles use ASCII
  // "Spy x Family"; Cinemeta may return "SPY×FAMILY". Drop punctuation, collapse.
  const norm = title.replace(/[×✕]/g, ' x ').replace(/[^\w\s-]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!norm) return null
  const ep2 = String(epNum).padStart(2, '0')
  for (const group of ['[SubsPlease]', '[Erai-raws]', '']) {
    const query = `${group} ${norm} - ${ep2}`.trim()
    let entries = null
    try {
      const r = await safeFetch(`${FEED_BASE}/json?q=${encodeURIComponent(query)}&limit=40`,
        { headers: { Accept: 'application/json', 'User-Agent': 'SmartSubsTR/1.2.0' } },
        { provider: 'animetosho', timeoutMs })
      if (!r.ok) continue
      entries = await r.json().catch(() => null)
    } catch (_) { continue }
    if (!Array.isArray(entries)) continue
    const cands = entries.filter(e =>
      isSingleEpisode(e.title || '') && /\.mkv/i.test(e.title || '') &&
      parseTitleEpisode(e.title || '') === epNum && e.info_hash)
    // Prefer 1080p > 720p > anything else (matches the user's likely release tier).
    cands.sort((a, b) => { const s = t => /1080p/i.test(t) ? 2 : /720p/i.test(t) ? 1 : 0; return s(b.title || '') - s(a.title || '') })
    for (const c of cands.slice(0, 3)) {
      const raw = await fetchRawByInfoHash({ infoHash: c.info_hash, timeoutMs })
      if (raw?.assText) {
        console.log(`[ANIMETOSHO] title+ep fallback hit: ${(c.title || '').slice(0, 70)} (${group || 'any'})`)
        return { ...raw, title: c.title, viaTitle: true }
      }
    }
  }
  return null
}

// AnimeTosho is keyless — testKey always returns OK (just a connectivity check)
async function testKey() {
  try {
    const res = await safeFetch(
      `${FEED_BASE}/json?q=%5BSubsPlease%5D+Jujutsu+Kaisen+-+01&limit=1`,
      { headers: { 'Accept': 'application/json', 'User-Agent': 'SmartSubsTR/1.2.0' } },
      { provider: 'animetosho', timeoutMs: 8000 }
    )
    if (!res.ok) return { ok: false, message: `AnimeTosho feed HTTP ${res.status}` }
    const data = await res.json()
    const count = Array.isArray(data) ? data.length : 0
    return {
      ok: true,
      message: `OK. AnimeTosho feed canlı. Test sorgusu ${count} sonuç döndürdü. Key gerektirmez.`,
    }
  } catch (err) {
    return { ok: false, message: `AnimeTosho bağlantı hatası: ${err.message}` }
  }
}

module.exports = {
  fetchSubtitle,
  fetchRawByInfoHash,
  fetchRawByImdbEpisode,
  testKey,
  id: 'animetosho',
  name: 'AnimeTosho (Anime)',
}
