'use strict'

// OpenSubtitles V1 (with API key) — the existing implementation, just moved
// into the new providers tree. Also supports V3 fallback (Stremio's official
// OpenSubtitlesV3 proxy, no auth required).

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')
const { maskKey } = require('../config')

const API_BASE = 'https://api.opensubtitles.com/api/v1'
const V3_BASE = 'https://opensubtitles-v3.strem.io'

function stripTtPrefix(id) { return String(id).replace(/^tt/i, '') }

async function fetchWithRetry(url, options, { attempts = 3, baseDelayMs = 500, timeoutMs } = {}) {
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try {
      // safeFetch enforces HTTPS, host allowlist, private-IP block, timeout, size cap.
      const res = await safeFetch(url, options, { provider: 'opensubtitles', timeoutMs })
      if (res.status === 429) {
        const ra = parseInt(res.headers.get('retry-after') || '5', 10)
        await new Promise(r => setTimeout(r, Math.max(ra * 1000, baseDelayMs * Math.pow(2, i))))
        continue
      }
      return res
    } catch (err) {
      lastErr = err
      if (i === attempts - 1) break
      await new Promise(r => setTimeout(r, baseDelayMs * Math.pow(2, i)))
    }
  }
  throw lastErr || new Error('All retry attempts exhausted')
}

// Re-use the shared decoder (handles UTF-8/UTF-16 BOM, fallback heuristics
// for Windows-1254 Turkish / Windows-1256 Arabic) — Aslı's findings #1 + #2.
const { decodeSubtitleBuffer } = require('./decode')
function decodeBufferToUtf8(buf) { return decodeSubtitleBuffer(buf) }

// V1 (API key) path
// Extract the "release tag" from a filename. Standard scene/p2p release
// names end with "-GROUP" before the extension (NTb, FLUX, HONE, RARBG,
// TrollUHD, etc.). This tag is the most reliable signal that two
// filenames refer to the same physical release. Returns lowercased tag
// or null. Examples:
//   "Show.S01E01.1080p.WEB-DL.x264-NTb.mkv" -> "ntb"
//   "[SubsPlease] Show - 01 (1080p) [ABCD].mkv" -> "subsplease"
function extractReleaseTag(filename) {
  if (!filename || typeof filename !== 'string') return null
  // Standard scene/p2p tail: -GROUP.ext
  const sceneMatch = filename.match(/-([A-Za-z0-9]{2,12})\.(mkv|mp4|avi|m4v|webm)$/i)
  if (sceneMatch) return sceneMatch[1].toLowerCase()
  // Anime fansub leading bracket
  const animeMatch = filename.match(/^\[([A-Za-z0-9]+)\]/)
  if (animeMatch) return animeMatch[1].toLowerCase()
  return null
}

// Run the OS V1 (API-key) search and return the RANKED candidate list plus
// the request context (headers/lang/timeout) needed to download any of them.
// No /download POST happens here — that's the quota-metered step, deferred to
// downloadOsApiFile so single-fetch spends 1 quota unit and multi-fetch spends
// exactly N (one per distinct release it actually returns).
async function searchViaApiKey({ apiKey, userAgent, type, imdbId, season, episode, hideSDH, sourceLang, timeoutMs, releaseName, filenameHint, moviehash, moviebytesize, tmdbId }) {
  const numericId = stripTtPrefix(imdbId)
  const lang = (sourceLang || 'en').toLowerCase()
  const params = new URLSearchParams({
    imdb_id: numericId,
    languages: lang,
    order_by: 'download_count',
    order_direction: 'desc',
  })
  // TMDB id as alternate — Cinemeta exposes moviedb_id which OpenSubtitles
  // V1 accepts as `tmdb_id` (or `parent_tmdb_id` for series episode-level
  // searches). When Stremio's imdb_id is wrong (Saltburn→Re Zero class)
  // but TMDB id correct, this combo resolves correctly. Cost: 0 — extra
  // param on the same request.
  if (tmdbId) {
    if (type === 'series') {
      params.set('parent_tmdb_id', String(tmdbId))
    } else {
      params.set('tmdb_id', String(tmdbId))
    }
  }
  if (type === 'series') {
    if (season != null) params.set('season_number', String(season))
    if (episode != null) params.set('episode_number', String(episode))
  }
  // Day 2 fast-path: pass releaseName/filename as free-text query so
  // OpenSubtitles boosts release-matched subs in its result ordering.
  // This is independent of the imdb_id filter — both signals combine.
  if (releaseName) params.set('query', releaseName.slice(0, 200))

  // Hash-based perfect-sync lookup. When the caller supplies the
  // OpenSubtitles 64-bit hash + filesize of the actual video file (we
  // compute these from RD's direct URL via two Range fetches in
  // src/opensubtitles-hash.js), OpenSubtitles returns subs that match
  // THAT specific file's bytes — frame-accurate sync, no offset drift,
  // even when the imdb id is wrong or missing. This is opensubtitles
  // PRO's killer feature and the #1 differentiator we've been missing.
  if (moviehash && /^[a-f0-9]{16}$/i.test(moviehash)) {
    params.set('moviehash', moviehash.toLowerCase())
    if (moviebytesize && Number(moviebytesize) > 0) {
      params.set('moviebytesize', String(moviebytesize))
    }
    // moviehash_match=include tells the API to RETURN matched subs even
    // if imdb_id doesn't match (handles the Stremio-mapped-wrong-imdb
    // case where the hash still nails the right file). Without this,
    // OpenSubtitles intersects hash+imdb and may return empty.
    params.set('moviehash_match', 'include')
  }
  const ua = userAgent || 'SmartSubsTR v1.0.0'
  const headers = { 'Api-Key': apiKey, 'User-Agent': ua, 'Accept': 'application/json' }
  const searchRes = await fetchWithRetry(`${API_BASE}/subtitles?${params}`, { headers }, { timeoutMs })
  if (!searchRes.ok) {
    const body = await searchRes.text()
    throw new Error(`OS search failed (${searchRes.status}): ${body.slice(0, 200)}`)
  }
  const json = await searchRes.json()
  let data = json.data || []
  if (hideSDH !== false) {
    data = data.filter(r => !(r.attributes && (r.attributes.hearing_impaired || r.attributes.foreign_parts_only)))
  }

  // Day 2 fast-path re-rank: if we have a release tag hint, boost results
  // whose `release` attribute contains the same tag. This catches cases
  // where OpenSubtitles' default ranking puts a popular-but-mismatched
  // sub above a less-downloaded-but-perfectly-synced one.
  const wantedTag = extractReleaseTag(filenameHint || releaseName || '')
  if (wantedTag && data.length > 1) {
    const matchedIdx = data.findIndex(r => {
      const rel = String(r.attributes?.release || '').toLowerCase()
      return rel.includes(wantedTag)
    })
    if (matchedIdx > 0) {
      // Move the release-matched result to the front so single-fetch picks it.
      const [m] = data.splice(matchedIdx, 1)
      data.unshift(m)
    }
  }
  return { data, lang, headers, wantedTag, timeoutMs }
}

// Download a single ranked OS V1 row. This is the quota-metered step (POST
// /download counts against the consumer's daily limit), so callers decide how
// many rows to pass through here. releaseMatched is computed per-entry from the
// release tag — identical to the old single-fetch flag for the top pick.
async function downloadOsApiFile(best, { lang, headers, wantedTag, timeoutMs }) {
  if (!best) return null
  const fileId = best.attributes?.files?.[0]?.file_id
  if (!fileId) return null
  const entryMatched = wantedTag
    ? String(best.attributes?.release || '').toLowerCase().includes(wantedTag)
    : false
  const dlRes = await fetchWithRetry(`${API_BASE}/download`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: fileId }),
  }, { timeoutMs })
  if (!dlRes.ok) {
    const text = await dlRes.text()
    throw new Error(`OS download request failed (${dlRes.status}): ${text.slice(0, 200)}`)
  }
  const dl = await dlRes.json()
  if (!dl.link) throw new Error('OS: no download link in response')
  // OS serves the actual SRT file from files.opensubtitles.com or other
  // CDN subdomains we can't enumerate up-front. Allow any public host but
  // still block private IPs.
  const fileRes = await safeFetch(dl.link, {}, { provider: 'opensubtitles', allowAnyPublicHost: true, timeoutMs })
  if (!fileRes.ok) throw new Error(`OS file fetch failed (${fileRes.status})`)
  const buf = await fileRes.buffer()
  return {
    srtText: decodeBufferToUtf8(buf),
    language: lang,
    source: 'opensubtitles',
    releaseMatched: entryMatched,
    meta: {
      file_id: fileId,
      release: best.attributes?.release,
      downloads: best.attributes?.download_count,
      releaseTagWanted: wantedTag || null,
      releaseTagMatched: entryMatched,
    },
  }
}

async function fetchViaApiKey(args) {
  const ctx = await searchViaApiKey(args)
  const withSrt = ctx.data.find(r => r.attributes?.files?.[0]?.file_name?.toLowerCase().endsWith('.srt'))
  const best = withSrt || ctx.data[0]
  if (!best) return null
  return downloadOsApiFile(best, ctx)
}

// Fetch up to N DISTINCT-by-release OS V1 variants. Dedup by the `release`
// attribute so we never burn two download-quota units on byte-identical files;
// each surviving entry is a genuinely different release (= different sync).
async function fetchMultipleViaApiKey(args, limit) {
  const ctx = await searchViaApiKey(args)
  if (!ctx.data.length) return []
  const seen = new Set()
  const picks = []
  for (const r of ctx.data) {
    if (!r.attributes?.files?.[0]?.file_id) continue
    const relKey = String(r.attributes?.release || r.attributes.files[0].file_id).toLowerCase()
    if (seen.has(relKey)) continue
    seen.add(relKey)
    picks.push(r)
    if (picks.length >= limit) break
  }
  const results = await Promise.allSettled(picks.map(r => downloadOsApiFile(r, ctx)))
  return results.filter(x => x.status === 'fulfilled' && x.value).map(x => x.value)
}

// 2-letter → 3-letter ISO code map for V3 (which uses ISO 639-2 codes)
const ISO_3_MAP = {
  en: 'eng', tr: 'tur', ja: 'jpn', ko: 'kor', es: 'spa', fr: 'fre', de: 'ger',
  it: 'ita', pt: 'por', ru: 'rus', zh: 'chi', ar: 'ara', nl: 'dut', pl: 'pol',
  sv: 'swe', he: 'heb', fa: 'per', hi: 'hin', vi: 'vie', th: 'tha',
}

// V3 path (no auth — uses Stremio's official OpenSubtitlesV3 proxy)
async function fetchViaV3({ type, imdbId, season, episode, sourceLang, timeoutMs }) {
  const id = type === 'series' && season != null && episode != null
    ? `${imdbId}:${season}:${episode}`
    : imdbId
  const url = `${V3_BASE}/subtitles/${type}/${id}.json`
  const res = await fetchWithRetry(url, { headers: { 'Accept': 'application/json' } }, { timeoutMs })
  if (!res.ok) {
    throw new Error(`OS V3 search failed (${res.status})`)
  }
  const json = await res.json()
  const langCode = (sourceLang || 'en').toLowerCase()
  const lang3 = ISO_3_MAP[langCode] || langCode
  const subs = (json.subtitles || []).filter(s => s.lang === lang3 || s.lang === langCode)
  if (subs.length === 0) return null
  const best = subs[0]
  // V3 returns upstream subtitle URLs that may point to various CDNs.
  const fileRes = await safeFetch(best.url, {}, { provider: 'opensubtitles', allowAnyPublicHost: true, timeoutMs })
  if (!fileRes.ok) throw new Error(`OS V3 file fetch failed (${fileRes.status})`)
  const buf = await fileRes.buffer()
  return {
    srtText: decodeBufferToUtf8(buf),
    language: langCode,
    source: 'opensubtitles-v3',
    meta: { url: best.url, id: best.id },
  }
}

// Multi-variant V3. No download quota here (the proxy serves direct URLs), so
// this is the cheap path — take the top N distinct-by-URL entries and fetch
// them in parallel.
async function fetchMultipleViaV3({ type, imdbId, season, episode, sourceLang, timeoutMs }, limit) {
  const id = type === 'series' && season != null && episode != null
    ? `${imdbId}:${season}:${episode}`
    : imdbId
  const url = `${V3_BASE}/subtitles/${type}/${id}.json`
  const res = await fetchWithRetry(url, { headers: { 'Accept': 'application/json' } }, { timeoutMs })
  if (!res.ok) throw new Error(`OS V3 search failed (${res.status})`)
  const json = await res.json()
  const langCode = (sourceLang || 'en').toLowerCase()
  const lang3 = ISO_3_MAP[langCode] || langCode
  const subs = (json.subtitles || []).filter(s => s.lang === lang3 || s.lang === langCode)
  if (subs.length === 0) return []
  const seen = new Set()
  const picks = []
  for (const s of subs) {
    const key = String(s.url || s.id || '').toLowerCase()
    if (!s.url || seen.has(key)) continue
    seen.add(key)
    picks.push(s)
    if (picks.length >= limit) break
  }
  const results = await Promise.allSettled(picks.map(async (best) => {
    const fileRes = await safeFetch(best.url, {}, { provider: 'opensubtitles', allowAnyPublicHost: true, timeoutMs })
    if (!fileRes.ok) throw new Error(`OS V3 file fetch failed (${fileRes.status})`)
    const buf = await fileRes.buffer()
    return {
      srtText: decodeBufferToUtf8(buf),
      language: langCode,
      source: 'opensubtitles-v3',
      meta: { url: best.url, id: best.id },
    }
  }))
  return results.filter(x => x.status === 'fulfilled' && x.value).map(x => x.value)
}

async function fetchSubtitle(opts) {
  const { state, type, imdbId, season, episode, hideSDH, sourceLang, filenameHint, releaseName, moviehash, moviebytesize, tmdbId } = opts
  if (!state) return null
  const impl = state.impl || (state.apiKey ? 'apikey' : 'v3')
  const timeoutMs = state.providerTimeoutMs
  try {
    if (impl === 'apikey' && state.apiKey) {
      return await fetchViaApiKey({
        apiKey: state.apiKey, userAgent: state.userAgent,
        type, imdbId, season, episode, hideSDH, sourceLang, timeoutMs,
        // Day 2 fast-path hints — only used when state.apiKey is present.
        // V3 (the proxy fallback) doesn't expose query params, so we
        // can't apply the hint there; only the API-key path benefits.
        filenameHint, releaseName,
        // Day 5 hash-based perfect-sync lookup — caller (addon.js)
        // computed these from the RD direct URL via Range fetches.
        // Only the API-key path supports them; V3 proxy doesn't expose
        // hash params. Falsy values are no-ops in fetchViaApiKey.
        moviehash, moviebytesize,
        // Day 6 TMDB alternate id — caller (addon.js) extracted moviedb_id
        // from Cinemeta. Resolves the Saltburn→Re Zero wrong-mapping class
        // because TMDB is the more authoritative metadata source.
        tmdbId,
      })
    }
    return await fetchViaV3({ type, imdbId, season, episode, sourceLang, timeoutMs })
  } catch (err) {
    console.error(`[OS] fetch failed: ${err.message}`)
    return null
  }
}

// Multi-variant entry point used by the cross-provider pool (index.js
// fetchMultiple) to feed the AI-alternatives flow. Cap is modest because the
// API-key path spends one download-quota unit per returned variant; the AI
// flow asks for perProvider:2, so OS contributes at most 2 distinct releases.
async function fetchMultipleSubtitles(opts) {
  const { state, type, imdbId, season, episode, hideSDH, sourceLang, filenameHint, releaseName, moviehash, moviebytesize, tmdbId } = opts
  if (!state) return []
  const impl = state.impl || (state.apiKey ? 'apikey' : 'v3')
  const timeoutMs = state.providerTimeoutMs
  const limit = Math.max(1, Math.min(5, opts.limit || 3))
  try {
    if (impl === 'apikey' && state.apiKey) {
      return await fetchMultipleViaApiKey({
        apiKey: state.apiKey, userAgent: state.userAgent,
        type, imdbId, season, episode, hideSDH, sourceLang, timeoutMs,
        filenameHint, releaseName, moviehash, moviebytesize, tmdbId,
      }, limit)
    }
    return await fetchMultipleViaV3({ type, imdbId, season, episode, sourceLang, timeoutMs }, limit)
  } catch (err) {
    console.error(`[OS] multi fetch failed: ${err.message}`)
    return []
  }
}

async function testKey({ apiKey, userAgent }) {
  if (!apiKey) {
    // V3 mode — try a known IMDB id (Inception)
    try {
      const out = await fetchViaV3({ type: 'movie', imdbId: 'tt1375666' })
      return out ? { ok: true, message: 'V3 proxy çalışıyor. Anahtarsız mod kullanılabilir.' } : { ok: false, message: 'V3 proxy boş yanıt döndü' }
    } catch (err) {
      return { ok: false, message: `V3 testi başarısız: ${err.message}` }
    }
  }
  // Use the public /subtitles/search endpoint to validate the consumer API
  // key. /infos/user (the original test target) requires a bearer token from
  // POST /login, so it always 401s with "No token in request" for users who
  // only have a consumer key but didn't go through the login flow. Search
  // only needs the Api-Key header — if the key is valid we get JSON results,
  // if invalid we get 401/403 from OS.
  const ua = userAgent || 'SmartSubsTR v1.2.0'
  const url = `${API_BASE}/subtitles?imdb_id=1375666&languages=en&order_by=download_count&order_direction=desc`
  const res = await fetch(url, {
    headers: { 'Api-Key': apiKey, 'User-Agent': ua, 'Accept': 'application/json' },
  })
  if (res.status === 401 || res.status === 403) {
    const body = await res.text()
    // OS rejects when (a) the key is invalid OR (b) the User-Agent doesn't
    // match the one registered for the consumer at opensubtitles.com.
    // Both cases land here — give the user both diagnoses.
    return {
      ok: false,
      message: `HTTP ${res.status} — Key yanlış olabilir VEYA User-Agent ${ua === 'SmartSubsTR v1.2.0' ? '(default)' : `"${ua}"`} consumer'ında kayıtlı UA ile eşleşmiyor olabilir. Aşağıdaki "User-Agent" alanına consumer'ında kayıtlı UA'yı yazıp tekrar dene. Detay: ${body.slice(0, 120)}`,
    }
  }
  if (!res.ok) {
    const body = await res.text()
    return { ok: false, message: `HTTP ${res.status}: ${body.slice(0, 160)}` }
  }
  const json = await res.json().catch(() => ({}))
  const count = Array.isArray(json?.data) ? json.data.length : 0
  return {
    ok: true,
    message: `OK. Consumer key geçerli — Inception için ${count} altyazı bulundu.`,
    meta: { totalCount: json?.total_count, perPage: json?.per_page },
  }
}

module.exports = { fetchSubtitle, fetchMultipleSubtitles, testKey, id: 'opensubtitles', name: 'OpenSubtitles' }
