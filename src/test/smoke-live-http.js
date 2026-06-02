'use strict'

// Live HTTP smoke test — verifies the production subtitle endpoint returns
// a well-formed Stremio subtitles response. Use this AFTER every deploy
// to catch contract regressions BEFORE the user sees them.
//
// Usage:
//   node src/test/smoke-live-http.js                              # quick — just /api/health + dummy cfg shape
//   node src/test/smoke-live-http.js <cfg> <imdbId[:s:e]>         # full — call real subtitle endpoint
//
// Examples:
//   node src/test/smoke-live-http.js
//   node src/test/smoke-live-http.js eyJrIjo... tt9458304:1:10
//
// Env:
//   SMART_SUBS_HOST  override the default https://smart-subs-tr.onrender.com

const HOST = process.env.SMART_SUBS_HOST || 'https://smart-subs-tr.onrender.com'

const RESET = '\x1b[0m'
const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const DIM = '\x1b[2m'
const BOLD = '\x1b[1m'

let pass = 0
let fail = 0
let warn = 0

function ok(label) { console.log(`  ${GREEN}✓${RESET} ${label}`); pass++ }
function bad(label, detail) { console.log(`  ${RED}✗${RESET} ${label}${detail ? `\n      ${DIM}${detail}${RESET}` : ''}`); fail++ }
function warning(label, detail) { console.log(`  ${YELLOW}⚠${RESET} ${label}${detail ? `\n      ${DIM}${detail}${RESET}` : ''}`); warn++ }

async function http(url) {
  const t0 = Date.now()
  const res = await fetch(url)
  const ms = Date.now() - t0
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch (_) {}
  return { status: res.status, ms, text, json }
}

// === Shape validator — checks Stremio subtitles response contract ===
//
// Spec: { subtitles: [ { id: string, url: string, lang: string, label?: string, name?: string } ], cacheMaxAge?: number }
// SDK source: https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/responses/subtitles.md
function validateSubtitlesResponse(body) {
  const issues = []
  if (!body || typeof body !== 'object') {
    issues.push(`body is not an object (${typeof body})`)
    return issues
  }
  if (!Array.isArray(body.subtitles)) {
    issues.push(`.subtitles is not an array (${typeof body.subtitles})`)
    return issues
  }
  const ids = new Set()
  body.subtitles.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object') {
      issues.push(`entry[${i}] is not an object`)
      return
    }
    if (typeof entry.id !== 'string' || !entry.id) issues.push(`entry[${i}].id missing or not a string`)
    if (typeof entry.url !== 'string' || !entry.url) issues.push(`entry[${i}].url missing or not a string`)
    if (typeof entry.lang !== 'string' || !entry.lang) issues.push(`entry[${i}].lang missing or not a string`)
    // Accept three lang field shapes:
    //   1. Standard ISO 639-2/B ("tur", "eng")
    //   2. BCP 47 extension/region ("tur-TR", "tur-x-mkv")
    //   3. SubMaker-style category name ("Submarine MKV", "Make Turkish")
    //      — Stremio's langs package fails on non-ISO strings and falls
    //      back to using the raw string as the picker tab name, giving
    //      addons their own UI category.
    const STANDARD_LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/
    const CATEGORY_LANG_RE = /^[A-Za-zℹ⏳⏭⏰][\w \(\)\.\-_·×ℹ⏳⏭⏰]{1,38}$/
    if (entry.lang && !STANDARD_LANG_RE.test(entry.lang) && !CATEGORY_LANG_RE.test(entry.lang)) {
      issues.push(`entry[${i}].lang "${entry.lang}" not in expected format (ISO 639 / BCP 47 / SubMaker category)`)
    }
    if (ids.has(entry.id)) issues.push(`entry[${i}].id "${entry.id}" duplicates earlier entry — Stremio dedups by id, dropping silently`)
    ids.add(entry.id)
    // label is the SDK-documented human-readable field (post stremio-core PR #947).
    // name is a legacy fallback ignored by current stremio-core deserializer but harmless.
    if (typeof entry.label !== 'string' && typeof entry.name !== 'string') {
      issues.push(`entry[${i}] has neither label nor name — Omni iOS will render as "Subtitle (Submarine • TR)" template`)
    }
  })
  if (body.cacheMaxAge != null) {
    if (typeof body.cacheMaxAge !== 'number') issues.push('.cacheMaxAge is not a number')
    if (body.cacheMaxAge > 86400) issues.push(`.cacheMaxAge ${body.cacheMaxAge} > 24h — risks long Stremio-side caching of incomplete responses`)
  }
  return issues
}

async function checkHealth() {
  console.log(`${BOLD}1. /api/health${RESET}`)
  const r = await http(`${HOST}/api/health`)
  if (r.status !== 200) return bad(`HTTP ${r.status}`, r.text.slice(0, 200))
  if (!r.json?.ok) return bad('response not ok', JSON.stringify(r.json).slice(0, 200))
  ok(`alive — commit=${r.json.commit} uptime=${r.json.uptimeSec}s mem=${r.json.memMB}MB (${r.ms}ms)`)
  return r.json
}

async function checkManifestPublic() {
  console.log(`\n${BOLD}2. /manifest.json (unconfigured)${RESET}`)
  const r = await http(`${HOST}/manifest.json`)
  if (r.status !== 200) return bad(`HTTP ${r.status}`)
  if (r.json?.id !== 'com.smartsubs.tr') bad(`unexpected manifest id: ${r.json?.id}`)
  else ok(`id=${r.json.id} name="${r.json.name}" version=${r.json.version}`)
}

async function checkMinimalCfgInstallable() {
  console.log(`\n${BOLD}3. Minimal config is installable + usable (gtranslate keyless floor)${RESET}`)
  const encRes = await fetch(`${HOST}/api/encode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceLang: 'en', targetLang: 'tr' }),
  })
  const encJson = await encRes.json().catch(() => null)
  if (!encJson) return bad('encode returned non-JSON')

  // NEW contract: gtranslate is the universal keyless floor, so even a config
  // with NO explicit provider is installable + usable (it translates via Google
  // Translate). Previously this expected installable:false — obsolete now that
  // a blank config still works out of the box.
  if (encJson.ok && encJson.installable !== false && (encJson.manifestUrl || encJson.token)) {
    ok(`minimal cfg IS installable via gtranslate floor (ok=${encJson.ok})`)
  } else {
    bad(`expected minimal cfg to be installable now; got ok=${encJson.ok} installable=${encJson.installable}`)
  }

  // Subtitle endpoint via the token must resolve cleanly — 200 + a well-formed
  // subtitles array and NOT a config_invalid rejection (the whole point: a
  // keyless config is no longer "invalid").
  if (encJson.token) {
    const cfg = `t-${encJson.token}`
    const r = await http(`${HOST}/${cfg}/subtitles/series/tt9458304:1:10.json`)
    if (r.status === 200 && Array.isArray(r.json?.subtitles) && r.json.err !== 'config_invalid') {
      ok(`subtitle endpoint 200 + valid (no config_invalid), ${r.json.subtitles.length} entry/entries (${r.ms}ms)`)
    } else {
      bad(`expected 200 + valid subtitles[] (not config_invalid), got HTTP ${r.status} / ${JSON.stringify(r.json).slice(0, 120)}`)
    }
  }
}

async function checkRealCfg(cfg, stremioId) {
  console.log(`\n${BOLD}4. Subtitle endpoint with REAL cfg → ${stremioId}${RESET}`)
  const url = `${HOST}/${cfg}/subtitles/series/${encodeURIComponent(stremioId)}.json`
  console.log(`  ${DIM}GET ${url.replace(cfg, cfg.slice(0, 12) + '…')}${RESET}`)
  const r = await http(url)
  if (r.status !== 200) return bad(`HTTP ${r.status}`, r.text.slice(0, 400))
  if (!r.json) return bad('response not JSON', r.text.slice(0, 400))

  const issues = validateSubtitlesResponse(r.json)
  if (issues.length === 0) {
    ok(`shape valid — ${r.json.subtitles.length} entries, cacheMaxAge=${r.json.cacheMaxAge ?? 'unset'} (${r.ms}ms)`)
  } else {
    bad(`shape issues (${issues.length}):`, issues.join('\n      '))
  }

  console.log(`\n  ${DIM}response.subtitles[] preview:${RESET}`)
  r.json.subtitles.forEach((s, i) => {
    const labelOrName = s.label || s.name || '(no label/name)'
    console.log(`    [${i}] lang=${s.lang}  label="${labelOrName.slice(0, 60)}"`)
    console.log(`        id=${s.id?.slice(0, 60)}`)
    console.log(`        url=${(s.url || '').slice(0, 80)}...`)
  })

  // Group by lang — preview Stremio's picker tab layout
  const tabs = new Map()
  for (const s of r.json.subtitles) {
    if (!tabs.has(s.lang)) tabs.set(s.lang, [])
    tabs.get(s.lang).push(s.label || s.name || '(no label)')
  }
  console.log(`\n  ${BOLD}${DIM}Stremio picker tab layout (grouped by lang):${RESET}`)
  for (const [lang, labels] of tabs) {
    console.log(`    [${BOLD}${lang}${RESET}] (${labels.length} entr${labels.length > 1 ? 'ies' : 'y'})`)
    labels.forEach(l => console.log(`         · ${l.slice(0, 70)}`))
  }

  return r.json
}

;(async () => {
  console.log(`\n${BOLD}━━━ Submarine TR live HTTP smoke test ━━━${RESET}`)
  console.log(`Host: ${HOST}\n`)

  await checkHealth()
  await checkManifestPublic()
  await checkMinimalCfgInstallable()

  const cfg = process.argv[2]
  const stremioId = process.argv[3] || 'tt9458304:1:10'
  if (cfg) await checkRealCfg(cfg, stremioId)
  else console.log(`\n${DIM}(pass <cfg> as argv[2] to also test real subtitle endpoint)${RESET}`)

  console.log(`\n${BOLD}━━━ Summary ━━━${RESET}`)
  console.log(`  ${GREEN}${pass} pass${RESET}  ${warn ? `${YELLOW}${warn} warn${RESET}  ` : ''}${fail ? `${RED}${fail} fail${RESET}` : ''}`)
  process.exit(fail > 0 ? 1 : 0)
})().catch(err => {
  console.error(`${RED}FATAL${RESET}: ${err.message}`)
  console.error(err.stack)
  process.exit(2)
})
