'use strict'

// SubDL — https://subdl.com/api-doc
// Search returns matches; each match has a `url` to a .zip containing the
// .srt file. We download the zip and extract.

const fetch = require('node-fetch')
const { safeFetch } = require('../safe-fetch')

const BASE = 'https://api.subdl.com/api/v1'
const CDN_BASE = 'https://dl.subdl.com'

// Minimal in-memory ZIP reader. Sufficient for the small .srt-only archives
// that SubDL ships. Not a full implementation — supports stored + deflated
// entries only.
async function unzipFirstSrt(buf) {
  const zlib = require('zlib')
  // Find End of Central Directory record (EOCD)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break }
  }
  if (eocdOffset < 0) throw new Error('ZIP: EOCD not found')
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  let p = cdOffset
  while (p < buf.length && buf.readUInt32LE(p) === 0x02014b50) {
    const compMethod = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8')
    if (name.toLowerCase().endsWith('.srt')) {
      // Read local file header
      const lfh = localOffset
      const lfhNameLen = buf.readUInt16LE(lfh + 26)
      const lfhExtraLen = buf.readUInt16LE(lfh + 28)
      const dataStart = lfh + 30 + lfhNameLen + lfhExtraLen
      const compressedData = buf.slice(dataStart, dataStart + compSize)
      if (compMethod === 0) return compressedData
      if (compMethod === 8) return zlib.inflateRawSync(compressedData)
      throw new Error(`ZIP: unsupported compression method ${compMethod}`)
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  throw new Error('ZIP: no .srt entry found')
}

const { decodeSubtitleBuffer: decodeBufferToUtf8 } = require('./decode')

// Build the SubDL search params from the common args. Shared by single +
// multi fetch so both query the catalog identically (same hash/tmdb/release
// hints) — the only difference is how many of the returned rows we download.
function buildSubdlParams({ apiKey, type, imdbId, season, episode, sourceLang, moviehash, tmdbId, releaseName, filenameHint }) {
  // SubDL uses 2-letter uppercase language codes
  const langCode = (sourceLang || 'en').toUpperCase()
  const params = new URLSearchParams({
    api_key: apiKey,
    imdb_id: imdbId,
    languages: langCode,
    subs_per_page: '30',
  })

  // Hash-based perfect-sync lookup — SubDL also indexes by OpenSubtitles
  // 64-bit hash (`file_hash` param per their v1 docs). When the user has
  // RD enabled, addon.js computes the hash from the RD direct URL and
  // threads it here. Hash hit → perfect-sync match, even when imdb id
  // is wrong. Different uploader pool than OpenSubtitles → catches subs
  // that OpenSubtitles doesn't have.
  if (moviehash && /^[a-f0-9]{16}$/i.test(moviehash)) {
    params.set('file_hash', moviehash.toLowerCase())
  }

  // TMDB id alternate — Cinemeta exposes moviedb_id, SubDL accepts it as
  // `tmdb_id` (or `parent_tmdb_id` for series). Resolves Saltburn→Re Zero
  // class where IMDB is wrong but TMDB correct.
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
    params.set('type', 'tv')
  } else {
    params.set('type', 'movie')
  }

  // Free-text release name boost — SubDL's `film_name` param does fuzzy
  // search on the release name. Helps when the release group is in the
  // catalog but our imdb/tmdb-based search misses it because of weird
  // episode mapping. Only attached when not using hash (hash is more
  // precise so we don't dilute it with broader name match).
  if (!moviehash && (releaseName || filenameHint)) {
    const hint = String(releaseName || filenameHint).slice(0, 200)
    params.set('film_name', hint)
  }
  return { params, langCode }
}

// Run the SubDL search once and return the raw rows + langCode. No download.
async function searchSubdl(args) {
  const apiKey = args.state?.apiKey
  if (!apiKey) return { subs: [], langCode: 'EN' }
  const timeoutMs = args.state?.providerTimeoutMs
  const { params, langCode } = buildSubdlParams({ ...args, apiKey })
  const searchRes = await safeFetch(`${BASE}/subtitles?${params}`, {}, { provider: 'subdl', timeoutMs })
  if (!searchRes.ok) {
    const text = await searchRes.text()
    throw new Error(`SubDL search failed (${searchRes.status}): ${text.slice(0, 200)}`)
  }
  const json = await searchRes.json()
  if (json?.status === false) throw new Error(`SubDL: ${json?.error || json?.message || 'rejected'}`)
  return { subs: json?.subtitles || [], langCode }
}

// Download a single SubDL row: fetch its .zip from the CDN and extract the
// first .srt inside. Returns the normalized provider result shape.
async function downloadSubdlEntry(pick, langCode, state) {
  if (!pick?.url) return null
  const timeoutMs = state?.providerTimeoutMs
  const downloadUrl = pick.url.startsWith('http') ? pick.url : `${CDN_BASE}${pick.url}`
  // SubDL serves ZIP files from various CDNs (uploader-region dependent).
  // Allow any public host; SSRF still mitigated by private-IP block + HTTPS.
  const fileRes = await safeFetch(downloadUrl, {}, { provider: 'subdl', allowAnyPublicHost: true, timeoutMs })
  if (!fileRes.ok) throw new Error(`SubDL download failed (${fileRes.status})`)
  const buf = await fileRes.buffer()
  // SubDL serves .zip files; extract the .srt entry
  let srtBuf
  try { srtBuf = await unzipFirstSrt(buf) }
  catch (err) {
    // If it's not a zip, treat the buffer as the raw SRT
    if (/EOCD/i.test(err.message)) srtBuf = buf
    else throw err
  }
  return {
    srtText: decodeBufferToUtf8(srtBuf),
    language: langCode.toLowerCase(),
    source: 'subdl',
    meta: { release: pick.release_name, url: downloadUrl },
  }
}

async function fetchSubtitle(args) {
  const { subs, langCode } = await searchSubdl(args)
  if (subs.length === 0) return null
  // Pick first English sub
  const pick = subs.find(s => /\.srt$/i.test(s?.url || '')) || subs[0]
  return downloadSubdlEntry(pick, langCode, args.state)
}

// Fetch up to N DISTINCT-by-release SubDL variants. Distinct release names =
// distinct sync timings, which is exactly what the AI-alternatives pool needs
// (one of several is more likely to line up with the user's specific file).
// Dedup by release_name so we never download three zips of the same upload.
async function fetchMultipleSubtitles(args) {
  const limit = Math.max(1, Math.min(10, args.limit || 3))
  const { subs, langCode } = await searchSubdl(args)
  if (subs.length === 0) return []
  const srtSubs = subs.filter(s => /\.srt$/i.test(s?.url || ''))
  const pool = srtSubs.length > 0 ? srtSubs : subs
  const seen = new Set()
  const picks = []
  for (const sub of pool) {
    if (!sub?.url) continue
    const relKey = String(sub.release_name || sub.url).toLowerCase()
    if (seen.has(relKey)) continue
    seen.add(relKey)
    picks.push(sub)
    if (picks.length >= limit) break
  }
  // Parallel download — latency bounded by the slowest single zip, not the sum.
  const results = await Promise.allSettled(
    picks.map(s => downloadSubdlEntry(s, langCode, args.state))
  )
  return results
    .filter(r => r.status === 'fulfilled' && r.value)
    .map(r => r.value)
}

async function testKey({ apiKey }) {
  if (!apiKey) return { ok: false, message: 'API key gerekli' }
  const url = `${BASE}/subtitles?api_key=${encodeURIComponent(apiKey)}&imdb_id=tt1375666&languages=EN&subs_per_page=1&type=movie`
  const res = await fetch(url)
  if (!res.ok) {
    const text = await res.text()
    return { ok: false, message: `HTTP ${res.status}: ${text.slice(0, 120)}` }
  }
  const json = await res.json()
  if (json?.status === false) {
    return { ok: false, message: json?.error || json?.message || 'API rejected the key' }
  }
  return { ok: true, message: `OK. Inception için ${(json?.subtitles || []).length} altyazı bulundu.` }
}

module.exports = { fetchSubtitle, fetchMultipleSubtitles, testKey, id: 'subdl', name: 'SubDL' }
