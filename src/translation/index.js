'use strict'

// Translation provider registry + fallback dispatcher.
// `buildDispatcher(cfg)` reads cfg._providers.translation and builds a chain
// where the first enabled provider is PRIMARY and the rest are FALLBACK 1, 2, ...
// On batch failure (rate limit / quota / network), the dispatcher tries
// the next provider until one succeeds or all fail.

const PROVIDERS = {
  gemini: require('./gemini'),
  openai: require('./openai'),
  anthropic: require('./anthropic'),
  deepl: require('./deepl'),
  xai: require('./xai'),
  deepseek: require('./deepseek'),
  mistral: require('./mistral'),
  openrouter: require('./openrouter'),
  cloudflare: require('./cloudflare'),
  gtranslate: require('./google-translate'),
}

// Priority order matches public/configure.html's TRANSLATION_PROVIDERS array.
// First enabled = primary; subsequent enabled = fallback in this order.
const PRIORITY_ORDER = [
  'gemini', 'openai', 'anthropic', 'deepl',
  'xai', 'deepseek', 'mistral', 'openrouter',
  'cloudflare', 'gtranslate',
]

// Providers with no system-prompt concept — raw machine translation only.
// A refineMode dispatcher (buildSystemInstruction switches to the source-
// anchored "KAYNAK: … || TASLAK: …" polish prompt) must never include these:
// they translate/pass-through the composite literally, which can overwrite
// a GOOD primary translation with protocol garbage (audit 2026-07-02,
// finding B1 — the fallback chain used to include them unconditionally).
const RAW_MT_PROVIDER_IDS = new Set(['gtranslate', 'deepl'])

function buildDispatcher(cfg) {
  const txCfg = cfg._providers?.translation || {}
  // Honor user-defined order from configure.html. Fallback to registry
  // default (PRIORITY_ORDER). This is Cenk's finding #1 fix — translationOrder
  // is now actually wired from frontend to backend.
  const userOrder = Array.isArray(cfg.translationOrder) ? cfg.translationOrder.filter(id => PROVIDERS[id]) : []
  const order = userOrder.length > 0
    ? [...userOrder, ...PRIORITY_ORDER.filter(id => !userOrder.includes(id))]
    : PRIORITY_ORDER
  const enabled = order
    .filter(id => txCfg[id]?.enabled && PROVIDERS[id])
    .map(id => ({ id, module: PROVIDERS[id], state: txCfg[id] }))

  // Back-compat: if no _providers structure, fall back to flat geminiKeys
  if (enabled.length === 0 && Array.isArray(cfg.geminiKeys) && cfg.geminiKeys.length > 0) {
    enabled.push({
      id: 'gemini',
      module: PROVIDERS.gemini,
      state: { apiKeys: cfg.geminiKeys, model: cfg.geminiModel, enabled: true },
    })
  }

  // OPERATOR ENV FALLBACK — when the user's config has NO translation provider
  // (blank token, or they never flipped Gemini on), fall back to the operator's
  // own Gemini key set as an env var. For a personal/self-hosted deploy this
  // means EVERY install translates with ZERO per-install config: set
  // GEMINI_API_KEY once on the host and even a brand-new blank token works —
  // no need to wade through the configure page's many fields. Mirrors the
  // SUBDL_API_KEY / WYZIE_API_KEY env pattern on the subtitle side. Comma-
  // separated → rotating key pool (rate-limit defense).
  if (enabled.length === 0) {
    const envKeys = String(process.env.GEMINI_API_KEY || '').split(',').map(s => s.trim()).filter(Boolean)
    if (envKeys.length > 0) {
      enabled.push({
        id: 'gemini',
        module: PROVIDERS.gemini,
        state: { apiKeys: envKeys, model: process.env.GEMINI_MODEL || cfg.geminiModel || 'gemini-3.1-flash-lite', enabled: true },
      })
    }
  }

  // UNIVERSAL KEYLESS FLOOR — Google Translate needs no key. If NOTHING else is
  // configured (no _providers, no flat geminiKeys, no GEMINI_API_KEY env), fall
  // back to gtranslate so the addon ALWAYS translates out of the box: zero key,
  // zero env, zero config. This is the fix for "AI çeviri hiç devreye girmiyor"
  // — every blank/existing install now produces real Turkish (and the "AI"
  // picker category) instead of silently returning nothing. A user adds Gemini
  // later ONLY for higher quality; it's never required to get working subs.
  if (enabled.length === 0 && PROVIDERS.gtranslate) {
    enabled.push({
      id: 'gtranslate',
      module: PROVIDERS.gtranslate,
      state: { enabled: true },
    })
  }

  // Audit 2026-07-02 (finding B1): refineMode dispatcher — strip raw-MT
  // providers from the chain (see RAW_MT_PROVIDER_IDS above). Must run
  // AFTER the keyless gtranslate floor above, since that floor would
  // otherwise be the ONLY provider in a key-less refine attempt. If
  // nothing prompt-based remains, the dispatcher correctly comes back
  // not-ready and the refine caller (addon.js) skips the polish pass —
  // never worse than not refining, never a corrupted cache write.
  if (cfg.refineMode && enabled.length > 0) {
    for (let i = enabled.length - 1; i >= 0; i--) {
      if (RAW_MT_PROVIDER_IDS.has(enabled[i].id)) enabled.splice(i, 1)
    }
  }

  if (enabled.length === 0) {
    return {
      ready: false,
      errors: ['Hiç translation provider enable değil'],
      async translateBlocks() { return [] },
      getStats: () => [],
    }
  }

  // Telemetry: track per-provider stats over the dispatcher lifetime
  // (Cenk's finding #4). Exposed via dispatcher.getStats() and the
  // /api/translation-stats endpoint.
  const stats = new Map()
  function recordStats(id, delta) {
    if (!stats.has(id)) stats.set(id, { calls: 0, batches: 0, successes: 0, failures: 0, lastErr: null, lastUsedAt: 0 })
    const s = stats.get(id)
    s.calls += 1
    s.batches += delta.batches || 0
    s.successes += delta.successes || 0
    s.failures += delta.failures || 0
    if (delta.lastErr) s.lastErr = delta.lastErr
    s.lastUsedAt = Date.now()
  }

  const instances = enabled.map(p => ({
    id: p.id,
    name: p.module.name,
    instance: null,
    state: p.state,
    module: p.module,
  }))

  // Audit 2026-07-02 (finding B8): singleBatchMode sends the ENTIRE subtitle
  // in one call for max cross-line coherence, but every provider module caps
  // output tokens around 8192 (gemini/openai/cloudflare/anthropic) — a long
  // film (1000+ cues) produces a Turkish response that exceeds that cap, gets
  // truncated mid-response, fails parseBatchOutput's count-parity check,
  // retries the SAME too-long batch (mismatchRetries), then EVERY fallback
  // provider (same ~8192 caps), then last-ditch — all doomed identically, so
  // singleBatchMode's happy case becomes a guaranteed full-file
  // _partialFailure for exactly the long-content case it exists to help.
  const SINGLE_BATCH_SAFE_CUE_LIMIT = 400
  function getInstance(slot, blocksLength) {
    if (slot.instance) return slot.instance
    // Single Batch mode: ignore batchSize, send the whole subtitle in
    // ONE call. Max coherence (model sees everything) but risks token
    // limits on long content. User opt-in via cfg.singleBatchMode.
    const forceNormalBatch = cfg.singleBatchMode &&
      Number.isFinite(blocksLength) && blocksLength > SINGLE_BATCH_SAFE_CUE_LIMIT
    if (forceNormalBatch) {
      console.warn(`[TX] singleBatchMode requested but ${blocksLength} cues exceeds the safe ${SINGLE_BATCH_SAFE_CUE_LIMIT}-cue threshold (provider output-token caps would truncate) — falling back to normal batching for ${slot.id}`)
    }
    const effectiveBatchSize = (cfg.singleBatchMode && !forceNormalBatch)
      ? 100_000   // larger than any plausible subtitle length
      : cfg.batchSize
    const effectiveParallel = (cfg.singleBatchMode && !forceNormalBatch)
      ? 1         // only 1 batch makes only 1 worker meaningful
      : cfg.maxParallelBatches
    const fullCfg = {
      ...slot.state,
      sourceLang: cfg.sourceLang,
      targetLang: cfg.targetLang,
      batchSize: effectiveBatchSize,
      maxParallelBatches: effectiveParallel,
      // Translation tuning (SubMaker-style configurables)
      contextTailSize: cfg.contextTailSize,   // batch context window size
      mismatchRetries: cfg.mismatchRetries,   // count-mismatch retry budget
      // Content-aware prompt switches (#60) — anime detection drives the
      // honorific/name-order/keigo rules in buildSystemInstruction.
      isAnime: cfg.isAnime,
      preserveHonorifics: cfg.preserveHonorifics,
      // Two-pass refine (#72): when set, buildSystemInstruction + USER_PROMPT
      // switch to "polish already-Turkish draft" mode instead of translating.
      refineMode: cfg.refineMode,
    }
    try {
      slot.instance = slot.module.build(fullCfg)
      return slot.instance
    } catch (err) {
      console.error(`[TX] Failed to build ${slot.id}: ${err.message}`)
      recordStats(slot.id, { lastErr: err.message })
      return null
    }
  }

  // Per-batch fallback (Cenk's finding #2). Primary provider tries all
  // batches; whatever it fails on goes to FALLBACK 1; whatever THAT fails
  // on goes to FALLBACK 2; and so on. The pipeline only stops when every
  // batch has a successful result, OR every provider has been tried.
  async function translateBlocks(blocks, onProgress, onPartial, glossaryHeader) {
    if (!blocks || blocks.length === 0) return []

    // Stage 0: primary attempts everything
    const primary = instances[0]
    const primaryInst = getInstance(primary, blocks.length)
    if (!primaryInst) throw new Error(`Primary provider ${primary.id} could not be built`)

    console.log(`[TX] ${primary.id} (PRIMARY) translating ${blocks.length} blocks`)
    const first = await primaryInst.translateBlocks(blocks, onProgress, onPartial, glossaryHeader)
    recordStats(primary.id, first.stats)

    let resultBlocks = first.blocks
    let chunks = first.chunks
    let remainingFailed = first.failedIndices || []

    if (remainingFailed.length === 0) {
      console.log(`[TX] ${primary.id} succeeded fully (${first.stats.successes}/${first.stats.batches} batches)`)
      return resultBlocks.map(stripOkFlag)
    }

    console.warn(`[TX] ${primary.id} had ${remainingFailed.length} failed batch(es). Trying fallbacks...`)
    // DIAGNOSTIC: surface the fallback chain decision to /errors so we
    // can see in production WHY fallbacks did/didn't fire. Previously
    // only console.log existed which Render UI doesn't show easily.
    try {
      require('../error-log').recordInfo('tx-fallback-start',
        `Primary ${primary.id} had ${remainingFailed.length}/${first.stats.batches} failures. Fallback chain: ${instances.slice(1).map(s => s.id).join(' → ') || '(NONE — instances.length=' + instances.length + ')'}`,
        {
          primary: primary.id,
          totalBatches: first.stats.batches,
          primaryFailures: remainingFailed.length,
          fallbacksAvailable: instances.length - 1,
          fallbackIds: instances.slice(1).map(s => s.id),
        })
    } catch (_) {}

    // Stage 1..N: try each fallback only on the still-failed indices
    for (let i = 1; i < instances.length && remainingFailed.length > 0; i++) {
      const slot = instances[i]
      const inst = getInstance(slot, blocks.length)
      if (!inst) {
        // Surface why this provider was skipped — likely build failed
        // (missing/invalid key) since enabled+keyed should normally build.
        try {
          require('../error-log').recordWarning('tx-fallback-skip',
            `Fallback ${i} (${slot.id}) skipped — build returned null (missing key or build error). State: ${JSON.stringify({ enabled: slot.state?.enabled, hasApiKey: !!slot.state?.apiKey, apiKeysCount: Array.isArray(slot.state?.apiKeys) ? slot.state.apiKeys.filter(Boolean).length : 0 })}`,
            { fallbackPosition: i, slotId: slot.id })
        } catch (_) {}
        continue
      }
      const role = `FALLBACK ${i}`
      console.log(`[TX] ${slot.id} (${role}) retrying ${remainingFailed.length} batch(es)`)
      try {
        const retry = await inst.translateChunks(chunks, remainingFailed, onProgress, glossaryHeader)
        recordStats(slot.id, retry.stats)
        // Merge: for each successful retry, overwrite blocks in resultBlocks
        // at the right offset; rebuild remainingFailed from anything still
        // marked failed.
        const newlyFailed = []
        for (const r of retry.results) {
          // Compute the block offset of this chunk in resultBlocks
          let offset = 0
          for (let c = 0; c < r.chunkIndex; c++) offset += chunks[c].length
          for (let j = 0; j < r.blocks.length; j++) resultBlocks[offset + j] = r.blocks[j]
          if (r.failed) newlyFailed.push(r.chunkIndex)
        }
        remainingFailed = newlyFailed
      } catch (err) {
        recordStats(slot.id, { lastErr: err.message })
        console.warn(`[TX] ${slot.id} (${role}) threw: ${err.message}`)
      }
    }

    // LAST-DITCH RETRY: when every fallback has been tried and some
    // batches still failed, give the primary provider ONE MORE shot
    // with a small delay. Rate-limit windows are usually short
    // (15-60 s on free tiers) — by the time we've tried 2-3 providers
    // the primary's quota may have reset. Costs nothing on success
    // paths because this only runs if remainingFailed.length > 0.
    if (remainingFailed.length > 0 && instances.length > 0) {
      console.warn(`[TX] All providers tried, ${remainingFailed.length} batch(es) still failing — last-ditch retry on ${primary.id} after 1.5s`)
      await new Promise(r => setTimeout(r, 1500))
      try {
        const last = await primaryInst.translateChunks(chunks, remainingFailed, onProgress, glossaryHeader)
        recordStats(primary.id, last.stats)
        const stillFailed = []
        for (const r of last.results) {
          let offset = 0
          for (let c = 0; c < r.chunkIndex; c++) offset += chunks[c].length
          for (let j = 0; j < r.blocks.length; j++) resultBlocks[offset + j] = r.blocks[j]
          if (r.failed) stillFailed.push(r.chunkIndex)
        }
        remainingFailed = stillFailed
        if (last.stats.successes > 0) {
          console.log(`[TX] Last-ditch retry recovered ${last.stats.successes} batch(es) — partial → full conversion saved`)
        }
      } catch (err) {
        console.warn(`[TX] Last-ditch retry threw: ${err.message}`)
      }
    }

    // Cenk-rerun #2 fix: surface the partial failure so the caller can
    // decide. addon.js skips caching when this is set so next request
    // triggers a fresh attempt (usually succeeds once rate-limit window
    // has passed).
    if (remainingFailed.length > 0) {
      const failedLineCount = remainingFailed.reduce((sum, idx) => sum + chunks[idx].length, 0)
      console.error(`[TX] PARTIAL FAILURE: ${remainingFailed.length} batch(es) (~${failedLineCount} lines) un-translated after exhausting all ${instances.length} provider(s) + last-ditch retry; source text retained for those lines`)
      // Strip the failure marker so the SRT still renders cleanly; mark on
      // the result array so the caller can surface a warning to the user.
      resultBlocks._partialFailure = {
        failedBatches: remainingFailed.length,
        failedLines: failedLineCount,
        totalBatches: chunks.length,
      }
    }

    const out = resultBlocks.map(stripOkFlag)
    // Preserve the partial-failure metadata on the returned array
    if (resultBlocks._partialFailure) out._partialFailure = resultBlocks._partialFailure
    return out
  }

  function stripOkFlag(b) {
    const { _ok, _err, ...rest } = b
    return rest
  }

  return {
    ready: true,
    errors: [],
    // `model` exposed alongside id (audit 2026-07-02, finding B4) so
    // callers building a cache-fingerprint tag can derive it from the
    // dispatcher's ACTUAL resolved primary (respects userOrder + the env-
    // key/keyless-floor fallback chains) instead of re-deriving their own
    // guess at provider-selection order, which drifts out of sync.
    enabled: instances.map(s => ({ id: s.id, name: s.name, model: s.state?.model || null })),
    translateBlocks,
    getStats: () => Array.from(stats.entries()).map(([id, s]) => ({ id, ...s })),
  }
}

async function testProvider(id, payload) {
  const mod = PROVIDERS[id]
  if (!mod) return { ok: false, message: `Bilinmeyen provider: ${id}` }
  try { return await mod.testKey(payload || {}) }
  catch (err) { return { ok: false, message: `Hata: ${err.message}` } }
}

module.exports = { PROVIDERS, PRIORITY_ORDER, buildDispatcher, testProvider }
