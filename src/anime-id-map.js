'use strict'

// Universal anime-id → IMDB resolver, backed by a bundled cross-map dataset
// (src/data/anime-map.json, trimmed from Fribb/anime-lists). Maps mal / kitsu /
// anidb / anilist / simkl / tmdb / tvdb ids → imdb (+ tmdb/tvdb/type) with O(1)
// in-memory lookup and ZERO per-request network calls.
//
// Why: anime is opened via many catalog addons that each use a different id
// scheme. Subtitle providers index by IMDB. Previously only tt/kitsu/mal were
// handled (kitsu/mal via flaky live API hops); every other scheme returned
// NOTHING. This dataset resolves ~8.6k well-known anime instantly; brand-new /
// niche titles not in the set fall back to the live title→Cinemeta path in
// addon.js. Bundled (not fetched) so a cold start has no network dependency.
//
// Memory: ~1.3MB JSON → ~12-15MB heap. Fits the 512MB Render free tier.

let DATA = null
let loaded = false
const idx = {
  mal: new Map(), kitsu: new Map(), anidb: new Map(),
  anilist: new Map(), simkl: new Map(), tvdb: new Map(),
  tmdbTv: new Map(), tmdbMovie: new Map(), imdb: new Map(),
}

function load() {
  if (loaded) return
  loaded = true
  try {
    DATA = require('./data/anime-map.json')
    for (const e of DATA) {
      if (e.mal_id != null) idx.mal.set(Number(e.mal_id), e)
      if (e.kitsu_id != null) idx.kitsu.set(Number(e.kitsu_id), e)
      if (e.anidb_id != null) idx.anidb.set(Number(e.anidb_id), e)
      if (e.anilist_id != null) idx.anilist.set(Number(e.anilist_id), e)
      if (e.simkl_id != null) idx.simkl.set(Number(e.simkl_id), e)
      if (e.tvdb_id != null) idx.tvdb.set(Number(e.tvdb_id), e)
      if (e.imdb_id) idx.imdb.set(String(e.imdb_id), e)
      const tmdb = e.themoviedb_id
      if (tmdb && typeof tmdb === 'object') {
        if (tmdb.tv != null) idx.tmdbTv.set(Number(tmdb.tv), e)
        if (tmdb.movie != null) idx.tmdbMovie.set(Number(tmdb.movie), e)
      } else if (tmdb != null) {
        idx.tmdbTv.set(Number(tmdb), e)
      }
    }
  } catch (err) {
    DATA = []  // dataset missing/corrupt → resolver returns null, live fallback handles it
  }
}

function entryToResult(e) {
  if (!e) return null
  const type = /movie/i.test(e.type || '') ? 'movie' : 'series'
  const tmdb = e.themoviedb_id
  const tmdbId = (tmdb && typeof tmdb === 'object') ? (tmdb.tv ?? tmdb.movie ?? null) : (tmdb ?? null)
  return {
    imdbId: e.imdb_id || null,
    type,
    tmdbId: tmdbId != null ? Number(tmdbId) : null,
    tvdbId: e.tvdb_id != null ? Number(e.tvdb_id) : null,
    anidbId: e.anidb_id != null ? Number(e.anidb_id) : null,
    anilistId: e.anilist_id != null ? Number(e.anilist_id) : null,
    source: 'anime-map',
  }
}

// Resolve an anime id to imdb (+ tmdb/tvdb/type). Returns null on miss (caller
// falls back to live resolution). `source` ∈ mal|kitsu|anidb|anilist|simkl|tmdb|tvdb|imdb
function resolve(source, id) {
  load()
  if (id == null) return null
  const n = Number(id)
  let e = null
  switch (source) {
    case 'mal': e = idx.mal.get(n); break
    case 'kitsu': e = idx.kitsu.get(n); break
    case 'anidb': e = idx.anidb.get(n); break
    case 'anilist': e = idx.anilist.get(n); break
    case 'simkl': e = idx.simkl.get(n); break
    case 'tvdb': e = idx.tvdb.get(n); break
    case 'tmdb': e = idx.tmdbTv.get(n) || idx.tmdbMovie.get(n); break
    case 'imdb': e = idx.imdb.get(String(id)); break
    default: return null
  }
  return entryToResult(e)
}

function size() { load(); return Array.isArray(DATA) ? DATA.length : 0 }

module.exports = { resolve, size }
