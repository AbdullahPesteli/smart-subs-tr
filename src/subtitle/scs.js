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
  // We can ONLY check format here — SCS has no public validation endpoint.
  // Returning ok:true would be misleading (the user thinks their key works,
  // but we have no idea). Return ok:false with an explicit "unverified"
  // signal so the UI badges this as warning rather than success.
  // Audit finding: ln-623 (misleading test result).
  return {
    ok: false,
    unverified: true,
    message: 'Format uygun görünüyor ama SCS\'in public bir doğrulama endpoint\'i yok — gerçek doğrulama Stremio install\'da olacak. Key\'i şimdilik kaydet.',
  }
}

module.exports = { fetchSubtitle, testKey, id: 'scs', name: 'Stremio Community Subtitles' }
