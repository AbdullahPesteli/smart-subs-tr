'use strict'

// Auto-create GitHub Issues for critical server errors so the operator
// (you) gets a push notification on phone via GitHub Mobile / email,
// instead of having to remember to check /errors.
//
// Requires GITHUB_TOKEN env var (a personal access token with `repo`
// scope). If absent, silently no-op so dev/self-host doesn't break.
//
// Setup:
//   1) github.com/settings/tokens → Generate new token (classic)
//   2) Scope: repo (issues yetkisi için)
//   3) Render dashboard → Environment → GITHUB_TOKEN=ghp_...
//
// Repo defaults to AbdullahPesteli/smart-subs-tr; override with
// GITHUB_REPO=owner/name env var.

const crypto = require('crypto')
const fetch = require('node-fetch')

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || ''
const GITHUB_REPO = process.env.GITHUB_REPO || 'AbdullahPesteli/smart-subs-tr'
const ENABLED = !!GITHUB_TOKEN

// Dedupe: track signatures we've already filed in the last 24h so a
// flapping error doesn't open 50 identical issues. Map<sig, timestamp>.
const recentSignatures = new Map()
const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000 // 24h

function makeSignature(entry) {
  // Stable signature based on source + first 80 chars of message.
  // Context-specific details (e.g. IMDB id, exact line numbers) excluded
  // so a pattern like "wyzie 403" only opens ONE issue regardless of how
  // many movies hit it.
  const seed = `${entry.source}|${(entry.message || '').slice(0, 80)}`
  return crypto.createHash('sha1').update(seed).digest('hex').slice(0, 12)
}

function pruneOldSignatures() {
  const cutoff = Date.now() - DEDUPE_WINDOW_MS
  for (const [k, ts] of recentSignatures) {
    if (ts < cutoff) recentSignatures.delete(k)
  }
}

async function maybeOpenIssue(entry, { buildInfo, recentErrors = [] } = {}) {
  if (!ENABLED) return { skipped: 'no_token' }
  if (entry.severity !== 'error') return { skipped: 'not_error_severity' }

  const signature = makeSignature(entry)
  pruneOldSignatures()
  if (recentSignatures.has(signature)) return { skipped: 'deduped', signature }

  const title = `[auto] ${entry.source}: ${(entry.message || '').slice(0, 100)}`
  const ctx = entry.context ? '\n\n```json\n' + JSON.stringify(entry.context, null, 2) + '\n```' : ''
  const recentLines = recentErrors.slice(0, 10).map(e =>
    `- \`${e.ts}\` **${e.severity}** \`${e.source}\` — ${e.message.slice(0, 120)}`
  ).join('\n')
  const buildLine = buildInfo
    ? `\n\n**Build:** \`${buildInfo.commit}\` · ${buildInfo.version || '?'} · boot ${buildInfo.bootTime || '?'}`
    : ''
  const body = `## Error
${entry.message}${ctx}

**Source:** \`${entry.source}\`
**Time:** \`${entry.ts}\`
**Signature:** \`${signature}\` (used for dedupe in 24h window)${buildLine}

## Recent log context (last 10)
${recentLines || '_(empty)_'}

## Inspect live
- Errors inbox: https://smart-subs-tr.onrender.com/errors
- /api/errors JSON: https://smart-subs-tr.onrender.com/api/errors

---
_Auto-filed by smart-subs-tr error monitor. Comment \`/close\` and fix locally to dismiss._`

  try {
    const url = `https://api.github.com/repos/${GITHUB_REPO}/issues`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${GITHUB_TOKEN}`,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'smart-subs-tr-error-monitor',
      },
      body: JSON.stringify({
        title,
        body,
        labels: ['auto-detected', 'bug', `source:${entry.source}`],
      }),
    })
    if (!res.ok) {
      const text = await res.text()
      console.error(`[GH] Issue create failed (${res.status}): ${text.slice(0, 200)}`)
      return { ok: false, status: res.status, error: text.slice(0, 200) }
    }
    const json = await res.json()
    recentSignatures.set(signature, Date.now())
    console.log(`[GH] Opened issue #${json.number} for ${entry.source} (sig ${signature})`)
    return { ok: true, number: json.number, url: json.html_url, signature }
  } catch (err) {
    console.error(`[GH] Issue create network error: ${err.message}`)
    return { ok: false, error: err.message }
  }
}

module.exports = {
  ENABLED,
  GITHUB_REPO,
  maybeOpenIssue,
  makeSignature,  // exposed for tests
  _recentSignatures: recentSignatures,  // exposed for tests
}
