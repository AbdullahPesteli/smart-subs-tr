'use strict'

// OpenSubtitles 64-bit file hash — the killer feature behind every
// "frame-accurate sync" subtitle pick in OpenSubtitles' catalog. Same
// algorithm used by Kodi, VLC, MPC-HC, opensubtitles PRO addon, and the
// original Perl/Python OpenSubtitles reference clients.
//
// Why this beats imdb-based lookup:
//   - imdb id can be wrong (Stremio metadata maps Saltburn → Re Zero!)
//   - imdb id is many-to-many with video files (any release group's rip
//     of the same episode shares the imdb id but different sync timing)
//   - hash matches a SPECIFIC file's BYTES → returned sub is guaranteed
//     synced to that exact release (frame-accurate, no offset drift)
//
// Algorithm (per OpenSubtitles wiki — stable since 2006):
//   1. Read first 64 KB of file into 8192 little-endian 64-bit ints
//   2. Read last 64 KB of file into 8192 little-endian 64-bit ints
//   3. Sum all of them PLUS the file size, mod 2^64
//   4. Format as zero-padded 16-char lowercase hex
//
// Our adaptation:
//   - We don't have local files — we work with Real-Debrid direct CDN
//     URLs. Range requests fetch first 64 KB and last 64 KB without
//     downloading the whole file (typical 2 GB MKV: 128 KB transfer ≈
//     2 seconds on Render's bandwidth instead of 60+ seconds full-fetch).
//   - We use BigInt for 64-bit math (Node.js's only safe 64-bit type).
//   - Hash + filesize get passed to OpenSubtitles V1 as `moviehash` +
//     `moviebytesize` params, which short-circuits its catalog lookup
//     to a direct match.

const https = require('https')
const http = require('http')
const { URL } = require('url')

const CHUNK_SIZE = 65536  // 64 KB — OpenSubtitles algorithm constant
const HEAD_TIMEOUT_MS = 8000
const RANGE_TIMEOUT_MS = 12000

// Issue an HTTP request and resolve with the raw response. Used by both
// the HEAD probe (to get filesize) and the GET-with-Range probes (to
// fetch the head + tail 64 KB chunks).
function _request(url, method, extraHeaders, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed
    try { parsed = new URL(url) }
    catch { return reject(new Error('invalid url')) }
    const client = parsed.protocol === 'https:' ? https : http
    const opts = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers: {
        'User-Agent': 'SmartSubsTR/1.2.0 (OpenSubtitles hash probe)',
        ...extraHeaders,
      },
      timeout: timeoutMs,
    }
    const req = client.request(opts, (res) => resolve(res))
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error(`timeout ${timeoutMs}ms`))
    })
    req.end()
  })
}

// HEAD probe to get Content-Length. Some CDNs (RD) return Content-Length
// reliably; others don't. When missing we fall back to a Range GET on
// the first byte (the response's Content-Range header tells us total size).
async function getFileSize(url) {
  // First try HEAD — cheapest
  try {
    const res = await _request(url, 'HEAD', {}, HEAD_TIMEOUT_MS)
    // Consume the body to free the socket
    res.resume()
    const len = parseInt(res.headers['content-length'] || '0', 10)
    if (len > 0) return len
  } catch (_) { /* fall through to Range probe */ }

  // Fallback: Range GET of byte 0 — Content-Range header shape is
  // "bytes 0-0/12345678" where the last number is total size.
  const res = await _request(url, 'GET', { Range: 'bytes=0-0' }, HEAD_TIMEOUT_MS)
  res.resume()
  const cr = res.headers['content-range'] || ''
  const m = cr.match(/\/(\d+)\s*$/)
  if (m) return parseInt(m[1], 10)
  throw new Error(`could not determine file size (HEAD content-length missing, Content-Range="${cr}")`)
}

// Range GET that buffers the whole response (since 64 KB is tiny).
// Returns a Buffer of exactly (end - start + 1) bytes, or throws.
function rangeFetch(url, start, end) {
  return new Promise((resolve, reject) => {
    _request(url, 'GET', { Range: `bytes=${start}-${end}` }, RANGE_TIMEOUT_MS)
      .then((res) => {
        // 206 Partial Content is the standard response; some CDNs return
        // 200 with the full body (worse but we just slice). 416 means
        // out-of-range — should never happen since we computed from
        // file size, but defend against it.
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          res.resume()
          return reject(new Error(`range fetch HTTP ${res.statusCode}`))
        }
        const chunks = []
        let total = 0
        res.on('data', (c) => { chunks.push(c); total += c.length })
        res.on('end', () => {
          const buf = Buffer.concat(chunks, total)
          if (res.statusCode === 200 && buf.length > end - start + 1) {
            // CDN ignored Range and sent the whole file — slice what we want
            resolve(buf.slice(start, end + 1))
          } else {
            resolve(buf)
          }
        })
        res.on('error', reject)
      })
      .catch(reject)
  })
}

// Compute the OpenSubtitles hash for a remote video file.
//
// Returns: { hash, size, elapsedMs, bytesDownloaded } on success
//   - hash : 16-char lowercase hex string (e.g. "8e245d9679d31e12")
//   - size : file size in bytes (needed for OpenSubtitles' moviebytesize)
//
// Throws on:
//   - file too small (must be at least 128 KB for both chunks to fit)
//   - HEAD + Range fallback both failed to determine size
//   - any chunk fetch failure
//   - chunk size mismatch (CDN returned wrong amount of bytes)
async function computeOpenSubtitlesHash(url, opts = {}) {
  const t0 = Date.now()
  const knownSize = Number(opts.knownSize) || null
  const size = knownSize && knownSize > 0 ? knownSize : await getFileSize(url)
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(`invalid file size: ${size}`)
  }
  if (size < CHUNK_SIZE * 2) {
    throw new Error(`file too small for OpenSubtitles hash (${size} < ${CHUNK_SIZE * 2})`)
  }

  // Fetch head + tail in parallel — these are independent requests on
  // separate sockets, no need to serialize. Cuts compute time roughly
  // in half (head + tail ≈ 1-3s each → total ≈ 3s instead of 6s).
  const [headBuf, tailBuf] = await Promise.all([
    rangeFetch(url, 0, CHUNK_SIZE - 1),
    rangeFetch(url, size - CHUNK_SIZE, size - 1),
  ])

  if (headBuf.length !== CHUNK_SIZE) {
    throw new Error(`head chunk wrong size: got ${headBuf.length}, expected ${CHUNK_SIZE}`)
  }
  if (tailBuf.length !== CHUNK_SIZE) {
    throw new Error(`tail chunk wrong size: got ${tailBuf.length}, expected ${CHUNK_SIZE}`)
  }

  // 64-bit hash math — BigInt is Node's only safe 64-bit integer type.
  // We mod 2^64 after each add to stay within 64-bit range (the
  // OpenSubtitles algorithm explicitly specifies modular arithmetic).
  const MASK_64 = 0xFFFFFFFFFFFFFFFFn
  let hash = BigInt(size) & MASK_64
  const NUM_LONGS = CHUNK_SIZE / 8  // 8192

  for (let i = 0; i < NUM_LONGS; i++) {
    hash = (hash + headBuf.readBigUInt64LE(i * 8)) & MASK_64
  }
  for (let i = 0; i < NUM_LONGS; i++) {
    hash = (hash + tailBuf.readBigUInt64LE(i * 8)) & MASK_64
  }

  return {
    hash: hash.toString(16).padStart(16, '0'),
    size,
    elapsedMs: Date.now() - t0,
    bytesDownloaded: CHUNK_SIZE * 2,
  }
}

module.exports = {
  computeOpenSubtitlesHash,
  getFileSize,
  rangeFetch,
  CHUNK_SIZE,
}
