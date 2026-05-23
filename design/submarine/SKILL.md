---
name: submarine-design
description: Use this skill to generate well-branded interfaces and assets for Submarine, either for production or throwaway prototypes/mocks/etc. Contains essential design guidelines, colors, type, fonts, assets, and UI kit components for prototyping.
user-invocable: true
---

Read the README.md file within this skill, and explore the other available files.

Submarine is a Stremio addon that auto-translates film & TV subtitles into Turkish using AI. The product is **mobile-first, single-request** — every user-facing surface should communicate clarity, restraint, and the "fast, instant, one-shot" philosophy.

## Brand essentials (read this first)

- **Brand name:** Submarine. Always written with the "**Sub**" hecesi in mint-teal gradient `linear-gradient(135deg, #93F5DC, #2DD4BF)` (via `background-clip: text`) and "marine" in neutral off-white `#ECEEF2`. Same font, same weight (Geist 700, -1.5px tracking) — only the color splits. This is the brand's primary identifying mark; never invert, never put "marine" in color.

- **The split has a reason.** "Sub" reads first → users decode "subtitle" → product clarity in a single glance. If you ever need a tagline near the wordmark, never compete with this split; let it land.

- **Palette is NOT teal-tinted everywhere.** The base is *cool-neutral slate* (`#0B0E12` page, `#131820` cards). Mint/teal `#2DD4BF` + soft mint `#93F5DC` are **accents only** — they live in the app-icon tile, the wordmark's "Sub" hecesi, focus rings, active-provider glow, badge highlights, and primary button shadows. Never as ambient page wash, never as body text, never as ordinary borders.

- **Typography:** Geist (sans, 300–700), Geist Mono (400/500, for keys + badges + version pills), Instrument Serif (400 italic, for the page subtitle and rare body accents — not the wordmark anymore). Stylistic alternates `ss01, cv11, cv02` on by default.

## Files in this skill

| File | What's there |
|---|---|
| `README.md` | Product context, content fundamentals, visual foundations, iconography. Read this first. |
| `colors_and_type.css` | Drop-in design tokens. Defines all `--bg-*`, `--text-*`, `--accent*`, type scale, radii, shadows, motion, plus base body styles (grain overlay, fonts). Importing this gives you the brand for free. |
| `assets/wordmark.svg` | The official wordmark + app-icon tile combined into one SVG. |
| `assets/icon-glossary.md` | Emoji-as-iconography reference. Submarine uses emoji semantically — see the glossary before inventing icons. |
| `preview/*.html` | Specimen cards for every token group + component. Browse these to see the system applied. |
| `ui_kits/configure-panel/` | A React JSX recreation of the Stremio addon's `/configure` page — the only product surface. Use components from here (`Card.jsx`, `ProviderRow.jsx`, `Switch.jsx`, `Button.jsx`, etc.) when prototyping. |

## Content + voice quick reference

- Turkish primary, English technical terms code-switched in. **Don't** translate "API key", "fallback", "rate-limit", "manifest", "install", "stateless", "batch", "provider".
- Casual, technical, direct (`-sin/-sun`, never `-siniz`). No marketing fluff, no apologetic hedging.
- One emoji per row/card max, used as iconography (🔑 APIs, ⚡ install/fast, 🌐 languages, ⚙ settings, ✨ AI/translation, 📝 subtitles).
- Mid-dot `·` as separator in dense inline lists: `"30 saniye sürer · günde 1500 ücretsiz istek · kredi kartı gerekmez"`.
- `→` as flow indicator in instructions: `"Aç → token gir → test et"`.

## How to use this skill

**If creating visual artifacts** (slides, mocks, throwaway prototypes, marketing pages, social images):
1. Copy `colors_and_type.css` into your output directory and `<link>` it.
2. Use the Submarine wordmark from `assets/wordmark.svg`, or recreate it with the typographic split documented above.
3. Compose UI from `preview/` specimens or `ui_kits/configure-panel/` components. Don't invent new component patterns — the system is dense and intentional, follow it.
4. Keep mint/teal as accent only. If your output looks "all green", you've over-applied — pull back to neutral slate.

**If working on production code:**
1. Read `README.md` end-to-end. Note the mobile-first, single-request architecture context — it shapes every UX decision.
2. Mirror tokens from `colors_and_type.css` into your styling layer.
3. Pull components from `ui_kits/configure-panel/` as design reference (don't ship them as-is — they're not production-grade — but match their visual fidelity exactly).

**If the user invokes this skill without other guidance**, ask them what they want to build or design, ask 3–5 focused questions about audience, surface (configure panel? marketing image? deck slide?), and constraints, and act as an expert designer who outputs HTML artifacts _or_ production code, depending on the need.

## Source of truth

This skill was extracted from the **smart-subs-tr** Stremio addon source code at [github.com/AbdullahPesteli/smart-subs-tr](https://github.com/AbdullahPesteli/smart-subs-tr). The richest single design reference is `public/configure.html` in that repo. If you have access, browse it for additional component patterns (Quick Setup wizard, error-log inbox styling, cache management UI) not yet ported into this skill.
