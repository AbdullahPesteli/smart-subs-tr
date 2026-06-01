'use strict'

// Match a Real-Debrid torrent to a given imdb id + season/episode.
//
// The use case: user opens an episode in Stremio. Stremio's stream
// addon (Torrentio etc.) calls RD.addMagnet on their behalf to make
// the file streamable. By the time we're asked for subtitles (a
// parallel request from Stremio), the torrent should be in the user's
// RD /torrents listing.
//
// We:
//   1. Fetch the series title from Cinemeta (Stremio's official meta provider)
//   2. List user's recent torrents on RD
//   3. Parse each filename for SXXEYY + series name pattern
//   4. Return the best match (or null)
//
// Why this beats hitting Torrentio directly:
//   - Torrentio is Cloudflare-blocked from Render's IP range
//   - RD's /torrents endpoint is API-key authenticated — no rate limit
//     drama, no IP blocks
//   - It returns ONLY torrents the user actually has → no fishing through
//     a huge index to find the right release

const realdebrid = require('./realdebrid')
const { safeFetch } = require('../safe-fetch')

// Cinemeta is Stremio's metadata service. Free, no auth, public.
// We use it to translate imdb id → series title for filename matching.
const CINEMETA_BASE = 'https://v3-cinemeta.strem.io'
const CINEMETA_CACHE = new Map()  // imdbId → { title, year, ts }
const CINEMETA_TTL_MS = 24 * 60 * 60 * 1000  // 24h

async function getSeriesTitle(imdbId) {
  const cached = CINEMETA_CACHE.get(imdbId)
  if (cached && Date.now() - cached.ts < CINEMETA_TTL_MS) {
    return cached.title
  }
  try {
    const res = await safeFetch(`${CINEMETA_BASE}/meta/series/${encodeURIComponent(imdbId)}.json`, {
      headers: { 'Accept': 'application/json' },
    }, { provider: 'cinemeta', timeoutMs: 8000, allowAnyPublicHost: true })
    if (!res.ok) return null
    const json = await res.json()
    const title = json.meta?.name || null
    const year = json.meta?.releaseInfo || null
    if (title) {
      CINEMETA_CACHE.set(imdbId, { title, year, ts: Date.now() })
    }
    return title
  } catch (_) {
    return null
  }
}

// Also try movie meta if series 404s (some content is misclassified)
async function getMovieTitle(imdbId) {
  try {
    const res = await safeFetch(`${CINEMETA_BASE}/meta/movie/${encodeURIComponent(imdbId)}.json`, {
      headers: { 'Accept': 'application/json' },
    }, { provider: 'cinemeta', timeoutMs: 8000, allowAnyPublicHost: true })
    if (!res.ok) return null
    const json = await res.json()
    return json.meta?.name || null
  } catch (_) {
    return null
  }
}

// Normalize a title for fuzzy matching: lowercase, strip non-alnum,
// collapse whitespace. "The Witcher: Season 2!" → "thewitcherseason2"
function normalizeTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

// Parse season + episode from a release filename.
// Supports:
//   - S01E02, s1e2                — standard western TV convention
//   - 1x02, 01x02                  — secondary western convention
//   - .102.                        — 3-digit shorthand (S=1, E=02)
//   - "[Group] Show - 10 [1080p]"  — ANIME FANSUB convention (assumes S1)
//     Common for Erai-raws, SubsPlease, HorribleSubs, Judas, ASW, etc.
//     Most anime ship as single-season torrents; the "season" concept
//     doesn't apply (One Piece ep 1000 is still treated as S1E1000).
// Returns: { season, episode } or null
function parseSeasonEpisode(filename) {
  const f = String(filename || '')
  // SXXEYY most common — accept optional separator between S## and E##
  // (e.g. "S01.E03", "S01 E03", "S01_E03"). Without the separator class
  // we miss the very common dotted naming convention ("Show.S01.E04.mkv").
  let m = f.match(/\b[Ss](\d{1,2})[\s._-]*[Ee](\d{1,3})\b/)
  if (m) return { season: Number(m[1]), episode: Number(m[2]) }
  // 1x02 / 01x02
  m = f.match(/\b(\d{1,2})x(\d{1,3})\b/)
  if (m) return { season: Number(m[1]), episode: Number(m[2]) }
  // .NNN. (e.g. .102. → S1E02) — only when season < 10
  m = f.match(/[.\-_\s](\d)(\d{2})[.\-_\s]/)
  if (m) return { season: Number(m[1]), episode: Number(m[2]) }
  // Anime fansub: "Show - 10 [...]" or "Show - 10.mkv" — assume season 1.
  // STRICT trailing context: bracket / paren-with-digit / video extension /
  // version tag / end-of-string. The OLD loose `[\[\(\.]` matched naked
  // open-parens which caused false positives on movie titles like
  // "Whatever - 7 (movie title alone).mkv" → parsed as ep 7.
  //   \[                    — start of [1080p]/[multi-sub] bracket
  //   \(\s*\d               — start of "(1080p)" / "(720)" quality paren
  //   \.(?:mkv|mp4|avi|m4v) — video file extension boundary
  //   v\d                   — version tag like "28v2"
  //   $                     — end-of-name
  m = f.match(/\s-\s(\d{1,4})\s*(?:\[|\(\s*\d|\.(?:mkv|mp4|avi|m4v)\b|v\d|$)/i)
  if (m) {
    const ep = Number(m[1])
    // Reasonable bounds: anime episodes 1-2000. Anything outside is
    // probably a year/quality/random number.
    if (ep >= 1 && ep <= 2000) return { season: 1, episode: ep }
  }
  return null
}

// Score how well a torrent matches our wanted target.
// Higher = better. 0 = no match.
//
// Returns: { score, matchedFileIdx } — matchedFileIdx is the position
// of the specific episode within a batch's files[] when applicable
// (e.g. anime BD batches like "Dororo [OZR] BD 24-episode batch"
// whose TOP-level filename has no S01E10 but files[] do). For single-
// file torrents matchedFileIdx is null and the caller falls back to
// "largest video" selection.
function scoreTorrent(torrent, { titleNorm, season, episode, kind, extraTitleNorms = [] }) {
  const filename = torrent.filename || ''
  const fileNorm = normalizeTitle(filename)
  if (!fileNorm) return { score: 0, matchedFileIdx: null }

  let score = 0

  // Title match — strong signal. Beyond Cinemeta's canonical (usually English)
  // title we also accept any ALTERNATE title norm: anime romaji, native, and
  // synonyms from the meta provider. Without this a fansub torrent named
  // "[SubsPlease] Spy x Family" never matches when the canonical id is English
  // but the release is romaji/native — the #1 cause of "RD'de bulamadım" while
  // the user is literally watching the file. OR logic: best of all variants.
  // Defensive re-normalize so a caller passing raw titles still works
  // (normalizeTitle is idempotent on already-normalized input).
  const allNorms = [titleNorm, ...extraTitleNorms].map(normalizeTitle).filter(Boolean)
  if (allNorms.length > 0) {
    if (allNorms.some(n => fileNorm.includes(n))) {
      score += 100
    } else if (allNorms.some(n => n.length >= 12 && fileNorm.includes(n.slice(0, 12)))) {
      score += 40  // partial: first ~3 words / 12 chars of some variant present
    } else {
      return { score: 0, matchedFileIdx: null }  // no title variant matches — skip
    }
  }

  // For series: season + episode must match
  if (kind === 'series' && season != null && episode != null) {
    const se = parseSeasonEpisode(filename)
    if (se && se.season === season && se.episode === episode) {
      score += 200  // perfect SE match on TOP-LEVEL filename (single-file torrent)
      // matchedFileIdx stays null → caller picks largest video
    } else if (Array.isArray(torrent.files) && torrent.files.length > 0) {
      // BATCH detection: top-level filename has no S01E10 (or wrong one)
      // but files[] array exists and might contain the episode we want.
      // Find the file whose name matches S01E10.
      let matched = -1
      for (let i = 0; i < torrent.files.length; i++) {
        const f = torrent.files[i]
        // Skip non-video files (samples, subs, NFOs)
        if (!/\.(mkv|mp4|avi|m4v|webm)$/i.test(f.path || '')) continue
        const fileSe = parseSeasonEpisode(f.path || '')
        if (fileSe && fileSe.season === season && fileSe.episode === episode) {
          matched = i
          break
        }
      }
      if (matched >= 0) {
        score += 180  // batch-file match slightly weaker than top-level (less specific signal)
        return { score: score + bonusScore(torrent), matchedFileIdx: matched }
      }
      return { score: 0, matchedFileIdx: null }  // batch but episode not inside
    } else {
      return { score: 0, matchedFileIdx: null }  // can't determine SXEY anywhere
    }
  }

  return { score: score + bonusScore(torrent), matchedFileIdx: null }
}

// Bonus signals applied uniformly: file size, freshness, status, AND
// sub-format-friendliness (critical for embed extraction).
//
// Sub-format bias: matroska-subtitles only extracts TEXT codec subs
// (S_TEXT/UTF8, S_TEXT/ASS). PGS (BluRay native) and VobSub (DVD
// native) are BITMAP — need OCR which we don't have. So we prefer
// torrents likely to have text subs (fansub releases) over BluRay
// remuxes (which carry PGS).
function bonusScore(torrent) {
  let bonus = 0
  const filename = String(torrent.filename || '').toLowerCase()
  const bytes = Number(torrent.bytes || 0)

  // Fansub group keywords — these communities encode with text subs
  // (ASS for anime, allows karaoke/styling, lighter than BluRay PGS).
  // Discovered May 2026 after user's Dororo S1E10 case: OZR BD batch
  // was matched first but PGS-only → extraction failed. Erai-raws
  // batch (also in library) would have ASS subs but was lower-scored.
  // Now bias toward fansub releases for anime/Asian content.
  const TEXT_SUB_FRIENDLY = [
    'erai-raws', 'erai_raws', 'subsplease', 'horriblesubs', 'judas',
    'asw', 'yameii', 'commie', 'gjm', 'asakura', 'crunchyroll',
    'ember', 'lostyears', 'beatrice-raws', 'kawaiika', 'gst',
    'cleo', 'fff', 'underwater', 'doki', 'mezashite',
  ]
  if (TEXT_SUB_FRIENDLY.some(g => filename.includes(g))) {
    bonus += 60  // strong preference — extraction will likely succeed
  }

  // BluRay / REMUX / known PGS-only encoders — penalize because
  // bitmap subs are unusable for extraction. User can still pick
  // these manually via Stremio if they have an external sub source,
  // but for OUR embed extraction path we prefer text-sub torrents.
  const PGS_LIKELY = /\b(bluray|blu-ray|bdrip|remux|tigole|joy|ctrlhd|hdr10|dovi)\b/i
  const BD_TAG = /\bbd\b|\[ozr\]|\[zmnt\]/i
  if (PGS_LIKELY.test(filename) || BD_TAG.test(filename)) {
    bonus -= 40  // demote
  }

  if (bytes > 500 * 1024 * 1024) bonus += 5
  if (bytes > 2 * 1024 * 1024 * 1024) bonus += 10
  // Debrid-recency = "what the user just played". When Stremio plays a
  // stream it lands in the user's RD seconds before our lookup, so the MOST
  // recently added matching torrent is almost always the exact release on
  // screen. This is our best proxy for the playing file — Omni never sends
  // videoHash (confirmed: "Stremio sent NO extra"). Weighted strongly so it
  // decides WHICH release among multiple episode-matches — the root fix for
  // cross-release embed desync. PGS demotion still applies, and the caller
  // falls back via `alternatives` if the freshest pick can't be extracted.
  if (torrent.added) {
    const ageMs = Date.now() - new Date(torrent.added).getTime()
    if (ageMs < 120_000) bonus += 120        // <2min — almost certainly just played
    else if (ageMs < 900_000) bonus += 80    // <15min
    else if (ageMs < 3600_000) bonus += 40   // <1h
    else if (ageMs < 21_600_000) bonus += 15 // <6h
  }
  if (torrent.status === 'downloaded') bonus += 15
  return bonus
}

// Added-timestamp in ms (0 when missing) — used as a recency tiebreaker so
// that among equal-score episode matches, the most-recently-added (the
// release the user just played) wins.
function addedMs(t) { return t && t.added ? new Date(t.added).getTime() : 0 }

// Main entry: find the user's RD torrent matching this Stremio request.
// Returns { torrent, score, matchedFileIdx?, title, candidatesChecked, runnerUp } | { error, ... }
//
// Two-phase matching:
//   1. CHEAP PASS: score every torrent using just listTorrents() data
//      (top-level filename only). Single-file torrents win here without
//      needing extra API calls.
//   2. EXPENSIVE PASS (batch fallback): if cheap pass found no perfect-
//      SE match but DID find title-matched torrents, fetch getTorrentInfo
//      for each (parallel, capped at top 5) to access files[] and re-
//      score with batch episode detection. Solves the "Dororo BD batch
//      24 episodes" class — top-level filename = batch name, no S01E10,
//      but files[].path each contain the right pattern.
//
// matchedFileIdx (when present) is the 0-based index into the
// path-sorted SELECTED files of the chosen torrent, telling the caller
// (runEmbedExtraction) exactly which episode file to download instead
// of falling back to "largest video" which would pick episode 1 from a
// 24-episode batch.
async function findTorrentForImdb(token, { imdbId, season, episode, kind = 'series', extraTitleNorms = [] }) {
  if (!token) return null

  // Fetch title from Cinemeta in parallel with torrent list.
  //
  // listAllTorrents (paginated) instead of listTorrents (single page,
  // limit=50). User's RD library can easily have 100-1000+ torrents
  // (anime watchers especially — full series batches eat many slots).
  // With the old single-page query we missed any torrent past index 50
  // → "no_torrent" placeholder even when the user clearly had it
  // (verified real case: Dororo BD batch on page 2 of user's library).
  const titlePromise = kind === 'series' ? getSeriesTitle(imdbId) : getMovieTitle(imdbId)
  const torrentsPromise = realdebrid.listAllTorrents(token)

  let title, torrents
  try {
    ;[title, torrents] = await Promise.all([titlePromise, torrentsPromise])
  } catch (err) {
    return { error: `lookup_failed: ${err.message}` }
  }

  if (!Array.isArray(torrents) || torrents.length === 0) {
    return { error: 'no_torrents', title }
  }

  const titleNorm = normalizeTitle(title || imdbId)

  // PHASE 1 — cheap pass on top-level filenames only
  const phase1 = torrents
    .map(t => {
      const r = scoreTorrent(t, { titleNorm, season, episode, kind, extraTitleNorms })
      return { torrent: t, score: r.score, matchedFileIdx: r.matchedFileIdx }
    })
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score || addedMs(b.torrent) - addedMs(a.torrent))

  if (phase1.length > 0) {
    const best = phase1[0]
    return {
      torrent: best.torrent,
      score: best.score,
      matchedFileIdx: best.matchedFileIdx,
      title,
      candidatesChecked: torrents.length,
      runnerUp: phase1[1]?.score || 0,
      // Top-5 alternatives so caller (runEmbedExtraction) can fall
      // back to next match when first hits no_text_subs (PGS-only BD).
      alternatives: phase1.slice(0, 5).map(s => ({
        torrent: s.torrent,
        score: s.score,
        matchedFileIdx: s.matchedFileIdx,
      })),
    }
  }

  // PHASE 2 — batch detection: get info for title-matched torrents,
  // re-score with files[] visibility. Only fires if Phase 1 found nothing.
  if (kind !== 'series' || season == null || episode == null) {
    return { error: 'no_match', title, candidatesChecked: torrents.length }
  }
  const matchNorms = [titleNorm, ...extraTitleNorms].map(normalizeTitle).filter(Boolean)
  const titleMatched = torrents.filter(t => {
    const fnNorm = normalizeTitle(t.filename || '')
    if (!fnNorm) return false
    return matchNorms.some(n => fnNorm.includes(n) || (n.length >= 12 && fnNorm.includes(n.slice(0, 12))))
  }).slice(0, 5)  // cap at 5 to avoid hammering RD API

  if (titleMatched.length === 0) {
    return { error: 'no_match', title, candidatesChecked: torrents.length }
  }

  // Fetch info for each title-matched torrent in parallel
  const infos = await Promise.all(titleMatched.map(async (t) => {
    try {
      const info = await realdebrid.getTorrentInfo(token, t.id)
      // Merge files[] into the torrent shape so scoreTorrent's batch
      // branch sees them
      return { ...t, files: info.files || [] }
    } catch (_) {
      return null
    }
  }))

  const phase2 = infos
    .filter(Boolean)
    .map(t => {
      const r = scoreTorrent(t, { titleNorm, season, episode, kind, extraTitleNorms })
      return { torrent: t, score: r.score, matchedFileIdx: r.matchedFileIdx }
    })
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score || addedMs(b.torrent) - addedMs(a.torrent))

  if (phase2.length === 0) {
    return { error: 'no_match_in_batch', title, candidatesChecked: torrents.length, batchesScanned: titleMatched.length }
  }

  const best = phase2[0]
  return {
    torrent: best.torrent,
    score: best.score,
    matchedFileIdx: best.matchedFileIdx,
    title,
    candidatesChecked: torrents.length,
    batchesScanned: titleMatched.length,
    runnerUp: phase2[1]?.score || 0,
    alternatives: phase2.slice(0, 5).map(s => ({
      torrent: s.torrent,
      score: s.score,
      matchedFileIdx: s.matchedFileIdx,
    })),
  }
}

// Extract a short, user-friendly release/group name from a torrent
// filename for picker labels. Examples:
//   "[Erai-raws] Dororo - 10 [...]" → "Erai-raws"
//   "Dororo (Season 1) (BD 1080p)(HEVC x265 10bit)(Eng-Subs)-Judas[TGx]" → "Judas"
//   "Dororo (2019) [BD 1080p HEVC FLAC] [Dual-Audio] [OZR]" → "OZR"
//   "Dororo 01-24 (1920x1080 HEVC2 EAC3) (Batch)" → "HEVC2"
//
// Priority order:
//   1. Bracketed group prefix `[Group]` (anime fansub convention)
//   2. Hyphenated suffix group `-Group[TGx]` or `-Group` (scene/BD convention)
//   3. Bracketed suffix `[GROUP]` (BD/REMUX convention)
//   4. Known TEXT_SUB_FRIENDLY name appearing anywhere in filename
//   5. Resolution+codec marker as a last resort (e.g. "HEVC2", "1080p")
//   6. "unknown"
//
// Always returned trimmed, max 24 chars, no surrounding brackets/dashes.
function getReleaseGroupName(filename) {
  const f = String(filename || '').trim()
  if (!f) return 'unknown'

  // 1. Leading bracket: [Erai-raws], [SubsPlease], [Judas], etc.
  let m = f.match(/^\[([^\]]{2,30})\]/)
  if (m) return m[1].trim().slice(0, 24)

  // 2. Hyphenated suffix before the file extension or [TGx]-style tag:
  //    "...-Judas[TGx].mkv" / "...-NTb.mkv" / "...-FLUX[TGx]"
  m = f.match(/-([A-Za-z][A-Za-z0-9_]{2,20})(?:\[[^\]]+\])?(?:\.(?:mkv|mp4|avi|m4v))?$/)
  if (m) return m[1].trim().slice(0, 24)

  // 3. Trailing bracket tag: "... [OZR]" / "... [Vyndros]"
  m = f.match(/\[([A-Za-z][A-Za-z0-9_-]{1,20})\]\s*(?:\.(?:mkv|mp4|avi|m4v))?\s*$/)
  if (m) return m[1].trim().slice(0, 24)

  // 4. Known TEXT_SUB_FRIENDLY group anywhere in name (case-insensitive)
  const known = ['Erai-raws', 'SubsPlease', 'HorribleSubs', 'Judas', 'ASW',
    'Yameii', 'Commie', 'GJM', 'Asakura', 'Crunchyroll', 'Ember',
    'LostYears', 'Beatrice-raws', 'Kawaiika', 'GST', 'Cleo', 'FFF',
    'Underwater', 'Doki', 'Mezashite', 'OZR', 'Tigole', 'Joy', 'CtrlHD',
    'NTb', 'FLUX', 'AMZN', 'WEB-DL']
  const lower = f.toLowerCase()
  for (const g of known) {
    if (lower.includes(g.toLowerCase())) return g
  }

  // 5. HEVC + codec marker (HEVC2 / HEVC x265 / x264-style identifiers)
  m = f.match(/\b(HEVC2|HEVC|x265|x264|AV1)\b/i)
  if (m) return m[1].toUpperCase()

  // 6. Resolution as final fallback (rare — most names have either group or codec)
  m = f.match(/\b(2160p|1080p|720p|480p)\b/i)
  if (m) return m[1].toLowerCase()

  return 'unknown'
}

module.exports = {
  findTorrentForImdb,
  getSeriesTitle,
  getMovieTitle,
  scoreTorrent,
  parseSeasonEpisode,
  normalizeTitle,
  getReleaseGroupName,
}
