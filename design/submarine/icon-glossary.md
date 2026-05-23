# Submarine — Icon Glossary

The brand uses **emoji as iconography**, not a stroked icon set. Each glyph below has been observed at a fixed semantic role inside the live UI. Reuse them consistently; don't substitute.

## Section / category icons (card headers)

| Glyph | Role |
|---|---|
| 🔑 | APIs (root section that contains both subtitle sources + translation providers) |
| ⚡ | Install in Stremio, Quick Setup, Real-Debrid integration, fast-path |
| 🌐 | Languages |
| ⚙ | Settings |

## Subsection icons (one level deeper)

| Glyph | Role |
|---|---|
| 📝 | Subtitle Sources |
| ✨ | Translation Providers, "What's new" |

## Vendor icons (provider rows)

| Glyph | Vendor |
|---|---|
| 🎬 | OpenSubtitles |
| 📺 | SubDL |
| 🗂️ | Wyzie Subs |
| 🍙 | Jimaku (Anime / Japanese source) |
| ✨ | Google Gemini |
| 🤖 | OpenAI |
| 🎯 | Anthropic (Claude) |
| 🇪🇺 | DeepL |
| 🚀 | xAI (Grok) |
| 🔍 | DeepSeek |
| 🌬️ | Mistral |
| ☁️ | Cloudflare Workers AI |
| 🔀 | OpenRouter |
| 🌍 | Google Translate |

## Feature / state icons (inside rows + switch labels)

| Glyph | Role |
|---|---|
| 🔒 | Token mode, encryption, security |
| 🎯 | Smart Skip (re-use of glyph in a different context — Anthropic vs Smart Skip — both ride on the "targeted" reading) |
| ⏭ | Auto-prewarm next episode |
| 📚 | Dual-language learn mode |
| 🍙 | Honorifics preservation |
| 🧪 | Experimental modes |

## System / status icons

| Glyph | Role |
|---|---|
| 🎉 | Success / completed setup |
| 🚨 | Errors, error inbox header |
| ✓ | Success status text |
| ✕ / × | Close, dismiss |
| 🔴 / 🟡 / 🔵 | Error / warn / info severity chips (errors page) |
| 👁 | Show / hide password |
| ⧉ | Copy URL / manifest |
| ⟳ | Refresh |
| 🗑 | Delete, clear cache |
| ▼ | Disclosure chevron (rotates 180° on open) |

## Typographic / inline glyphs (used in copy, not as icons)

| Glyph | Role |
|---|---|
| `→` | Flow / next-step indicator inside instructions: `"Aç → token gir → test et"` |
| `←` | Back / previous in wizard navigation |
| `·` | Mid-dot separator in dense inline lists |
| `↓` | Rare — used for "scroll down for more" |

## Preset chips (Languages card)

| Glyph | Preset |
|---|---|
| 🍙 | Anime preset (Japanese source, Jimaku + Wyzie on) |
| 📺 | Series preset (English source, OpenSubtitles V3) |
| 🎬 | Movies preset (English source, all stable providers) |

---

## Substitution rules

If you need a glyph for something not in this list:

1. **First** look for an existing object/abstract emoji that matches the surface (no faces, no hands, no animals — except Japanese cultural cues like 🍙 which are already part of the system).
2. **If nothing fits**, use a single Lucide icon at 1.5px stroke (`<i data-lucide="x">`) tinted `var(--text-1)`. Match Geist's restraint.
3. **Avoid** Heroicons solid, Material symbols, FontAwesome — they read too "product" against this editorial dark surface.

## Color use on icons

- **Card icons** (38×38 rounded squares): the box gets a gradient `linear-gradient(135deg, rgba(45, 212, 191,0.22), rgba(147, 245, 220,0.10))` with a 1px `--border-strong` outline and `--shadow-icon`; the emoji inside renders in its native color.
- **Subsection icons**: rendered at 13–14px inside a 22×22 unstyled container, no background.
- **Provider icons**: rendered at 14px inside a 28×28 rounded `rgba(45, 212, 191,0.12)` background.

Don't tint emoji. Don't render them grayscale (except on `.provider.disabled-row`, which applies `filter: grayscale(55%)` globally to the whole row — never targeted just at the emoji).
