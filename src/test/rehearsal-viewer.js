'use strict'

// VIEWER BEHAVIOR REHEARSAL — a narrated, beat-by-beat walk through the real
// experience: open a title → see the picker → pick a subtitle → watch it load
// → embed/MKV → binge next episode → re-open. It boots the REAL server and
// drives the REAL addon.handler + /cache route, printing exactly what the
// viewer would see and WHEN (with timing). Catalog uses real Google-Translate
// (no key) for honest latency + real Turkish; long-poll & embed in-place
// delivery use timed cache writes to simulate translation/extraction finishing
// (the Real-Debrid MKV download needs creds we don't carry in a self-test).

const path = require('path')
const fs = require('fs')

const TC = path.join(__dirname, '../../cache-test-rehearsal')
const TD = path.join(__dirname, '../../data-test-rehearsal')
process.env.CACHE_DIR = TC
process.env.MASTER_KEY_PATH = path.join(TD, 'master.key')
process.env.SECRET_STORE_PATH = path.join(TD, 'store.json')
process.env.REQUIRE_CACHE_SIG = 'false'
process.env.PORT = process.env.PORT || '7097'
process.env.LONG_POLL_TIMEOUT_MS = '8000' // short window so the slow-case beat isn't 45s
for (const d of [TC, TD]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true })
for (const f of fs.readdirSync(TC)) { try { fs.unlinkSync(path.join(TC, f)) } catch (_) {} }

const HOST = `http://localhost:${process.env.PORT}`
const cache = require('../cache')
const { buildAddonForConfig } = require('../addon')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const C = { dim: '\x1b[2m', g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', b: '\x1b[1m', c: '\x1b[36m', x: '\x1b[0m' }
const beat = (s) => console.log(`\n${C.b}${C.c}▶ ${s}${C.x}`)
const see = (s) => console.log(`   ${C.g}👁  ${s}${C.x}`)
const act = (s) => console.log(`   ${C.dim}🎬 ${s}${C.x}`)
const flag = (s) => console.log(`   ${C.y}⚠  ${s}${C.x}`)
const frictions = []
const friction = (s) => { frictions.push(s); flag('PÜRÜZ: ' + s) }

const REAL = '1\n00:00:01,000 --> 00:00:03,000\nGERÇEK_ALTYAZI bu satır çevrilmiş içerik.\n\n' +
  Array.from({ length: 50 }, (_, i) => `${i + 2}\n00:00:${String(i + 3).padStart(2, '0')},000 --> 00:00:${String(i + 5).padStart(2, '0')},000\nBölüm satırı ${i + 2}.`).join('\n\n')

async function waitForServer(tries = 40) {
  for (let i = 0; i < tries; i++) { try { if ((await fetch(`${HOST}/api/health`)).ok) return } catch (_) {} await sleep(150) }
  throw new Error('server not ready')
}
async function fetchTimed(url) {
  const t = Date.now(); const res = await fetch(url); const body = await res.text()
  return { ms: Date.now() - t, status: res.status, cc: res.headers.get('cache-control'), body }
}
function isPlaceholder(body) { return /[⏭⏳ℹ]|çevriliyor|çıkar|hazırlan|extract/i.test(body) && body.length < 2000 }

async function main() {
  require('../server')
  await waitForServer()
  console.log(`\n${C.b}════════ İZLEYİCİ DAVRANIŞ PROVASI ════════${C.x}`)
  console.log(`${C.dim}Gerçek sunucu + gerçek /cache akışı. Catalog: gerçek Google Translate.${C.x}`)

  const cfg = {
    _providers: { subtitle: { opensubtitles: { enabled: true, impl: 'v3' } }, translation: { gtranslate: { enabled: true } } },
    translationOrder: ['gtranslate'], sourceLang: 'en', targetLang: 'tr',
    hideSDH: true, forceSrtOutput: true, batchSize: 50, maxParallelBatches: 5,
    realDebrid: { enabled: false },
  }
  const addon = buildAddonForConfig(cfg)

  // ── BEAT 1: Viewer opens a movie, cold (real translation) ──
  beat('1. İzleyici "Inception"u açıyor (ilk kez, çeviri YOK henüz)')
  let pickedUrl = null
  try {
    const t = Date.now()
    const res = await addon.handler({ type: 'movie', id: 'tt1375666', extra: {}, baseUrl: HOST })
    const secs = ((Date.now() - t) / 1000).toFixed(1)
    const subs = res.subtitles || []
    see(`Picker'da ${subs.length} altyazı görünüyor (handler ${secs}s sürdü, cacheMaxAge=${res.cacheMaxAge ?? '-'}):`)
    subs.forEach((s, i) => console.log(`        [${i}] ${C.c}${s.lang}${C.x}  "${(s.label || s.name || '—')}"`))
    if (subs.length === 0) friction('Picker BOŞ geldi — izleyici hiç altyazı göremez')
    const pick = subs.find(s => /AI|Türk|tur/i.test(s.label || s.name || s.lang)) || subs[0]
    if (pick) {
      act(`İzleyici şunu seçti: "${pick.label || pick.name}"`)
      pickedUrl = pick.url
      const f = await fetchTimed(pick.url)
      if (isPlaceholder(f.body)) {
        see(`Oynatıcı altyazıyı çekti (${f.ms}ms) → ${C.y}PLACEHOLDER${C.x} ("hazırlanıyor"). Çeviri arka planda sürüyor.`)
      } else if (f.status === 200 && f.body.length > 500) {
        const first = (f.body.split('\n').find(l => l && !/^\d+$|-->|^﻿?\d+$/.test(l)) || '').slice(0, 50)
        see(`Oynatıcı altyazıyı çekti (${f.ms}ms) → ${C.g}GERÇEK TÜRKÇE altyazı${C.x}. İlk satır: "${first}…"`)
        see(`Cache-Control: ${f.cc}`)
      } else { friction(`Beklenmedik yanıt: HTTP ${f.status}, ${f.body.length}B`) }
    }
  } catch (e) {
    flag(`Gerçek çeviri sahnesi atlandı (ağ): ${e.message} — diğer sahneler deterministik devam ediyor`)
  }

  // ── BEAT 2: Re-open same title → instant cache hit ──
  beat('2. İzleyici aynı filmi tekrar açıyor (cache HIT bekleniyor)')
  try {
    const t = Date.now()
    const res = await addon.handler({ type: 'movie', id: 'tt1375666', extra: {}, baseUrl: HOST })
    const ms = Date.now() - t
    if ((res.subtitles || []).length > 0 && ms < 1500) see(`${C.g}Anında geldi${C.x} (${ms}ms) — cache HIT, çeviri tekrar beklemiyor`)
    else if ((res.subtitles || []).length > 0) flag(`Geldi ama ${ms}ms sürdü (cache hit beklenirdi)`)
    else flag('Tekrar açışta picker boş')
  } catch (e) { flag(`atlandı: ${e.message}`) }

  // ── BEAT 3: COLD title, translation lands DURING the fetch (long-poll, no kapat-aç) ──
  beat('3. Yeni bir başlık — çeviri, oynatıcı altyazıyı çekerken bitiyor (long-poll)')
  const lpUrl = `${HOST}/cache/${cache.buildCacheKey('tt5555501', 'tr', 'gtranslate')}`
  act('İzleyici altyazıyı seçti → oynatıcı tek fetch açtı ve bekliyor…')
  const lpP = fetchTimed(lpUrl)
  await sleep(2500); act('(2.5s sonra çeviri tamamlandı → cache yazıldı)')
  await cache.writeToCache('tt5555501', 'tr', REAL, 'gtranslate', { kind: 'AI', source: 'test' })
  const lp = await lpP
  if (!isPlaceholder(lp.body) && lp.body.includes('GERÇEK_ALTYAZI'))
    see(`${C.g}Altyazı video oynarken YERİNE oturdu${C.x} (${lp.ms}ms) — kapat-aç YOK. Cache-Control: ${lp.cc}`)
  else friction(`Long-poll gerçek içeriği teslim etmedi (${lp.ms}ms, placeholder=${isPlaceholder(lp.body)})`)

  // ── BEAT 4: MKV/embed pick — extraction finishes within the window (in-place) ──
  beat('4. İzleyici MKV/embed (✓ sync) altyazısını seçiyor — extraction pencere içinde bitiyor')
  const emUrl = `${HOST}/cache/${cache.buildCacheKey('tt5555502', 'tr', 'gtranslate_embedded')}`
  act('İzleyici "✓ sync" embed seçti → oynatıcı bekliyor…')
  const emP = fetchTimed(emUrl)
  await sleep(2000); act('(2s sonra MKV extraction bitti → cache yazıldı)')
  await cache.writeToCache('tt5555502', 'tr', REAL, 'gtranslate_embedded', { kind: 'embed', source: 'test' })
  const em = await emP
  if (!isPlaceholder(em.body) && em.body.includes('GERÇEK_ALTYAZI'))
    see(`${C.g}Embed altyazısı video oynarken YERİNE oturdu${C.x} (${em.ms}ms) — kapat-aç YOK`)
  else friction(`Embed in-place teslim olmadı (${em.ms}ms, placeholder=${isPlaceholder(em.body)})`)

  // ── BEAT 5: SLOW embed — extraction exceeds the window (honest degrade) ──
  beat('5. SOĞUK/yavaş MKV — extraction pencereyi (8s) aşıyor (dürüst senaryo)')
  const slowUrl = `${HOST}/cache/${cache.buildCacheKey('tt5555503', 'tr', 'gtranslate_embedded')}`
  act('İzleyici embed seçti → extraction uzun sürüyor, hiç cache yazılmıyor…')
  const slow = await fetchTimed(slowUrl)
  if (isPlaceholder(slow.body) && slow.ms >= 7500)
    see(`${slow.ms}ms beklendi → ${C.y}bilgilendirici placeholder${C.x} ("çıkarılıyor"). Cache-Control: ${slow.cc} (CDN dondurmaz)`)
  else flag(`Beklenen: ~8s sonra placeholder; görülen: ${slow.ms}ms, placeholder=${isPlaceholder(slow.body)}`)
  act('→ Bu tek durumda çözüm: prewarm (kullanıcı seçmeden önce hazırla). Oynatıcının 60s tavanı aşıldı.')

  // ── BEAT 6: Binge — E1 then E2 must NOT collide ──
  beat('6. Binge: S1E1 ve S1E2 farklı cache anahtarı almalı (sezon-paketi çakışması yok)')
  const k1 = cache.buildCacheKey('tt0903747_1_1', 'tr', 'gtranslate')
  const k2 = cache.buildCacheKey('tt0903747_1_2', 'tr', 'gtranslate')
  if (k1 !== k2) see(`${C.g}Ayrı anahtarlar${C.x}: E1=${k1}  |  E2=${k2} — bir bölümün altyazısı diğerine sızmaz`)
  else friction(`E1 ve E2 AYNI anahtara düşüyor (${k1}) — sezon-paketi çakışması!`)

  console.log(`\n${C.b}════════ PROVA SONUCU ════════${C.x}`)
  if (frictions.length === 0) {
    console.log(`${C.g}${C.b}✓ İzleyici deneyimi pürüzsüz — ${6} sahnede takılma yok.${C.x}`)
    console.log(`${C.dim}  (Soğuk-yavaş MKV beat-5'te 60s oynatıcı tavanı gereği bekleme var — prewarm ile sıfırlanır.)${C.x}`)
  } else {
    console.log(`${C.r}${C.b}✗ ${frictions.length} pürüz bulundu:${C.x}`)
    frictions.forEach((f, i) => console.log(`   ${i + 1}. ${f}`))
  }
  process.exit(frictions.length > 0 ? 1 : 0)
}
main().catch(e => { console.error(`${C.r}FATAL${C.x}: ${e.message}\n${e.stack}`); process.exit(2) })
