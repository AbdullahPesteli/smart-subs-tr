'use strict'

// Stremio Community Subtitles. The community-shared token and the user's
// own auth-key flow aren't documented in a public spec we can rely on.
// We attempt to hit the community endpoint as a best-effort and skip if
// nothing comes back. Real wiring will require talking to the SCS maintainer.

async function fetchSubtitle() {
  // Not implemented end-to-end. Returning null signals the dispatcher to
  // try the next subtitle source.
  return null
}

async function testKey({ apiKey }) {
  if (!apiKey || apiKey.length < 12) {
    return { ok: false, message: 'Auth key formatı geçersiz görünüyor' }
  }
  return {
    ok: true,
    message: 'Format OK. Gerçek doğrulama Stremio yüklendiğinde yapılır (SCS doğrulama endpoint\'i public değil).',
  }
}

module.exports = { fetchSubtitle, testKey, id: 'scs', name: 'Stremio Community Subtitles' }
