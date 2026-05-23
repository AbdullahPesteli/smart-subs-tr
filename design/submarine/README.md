# Submarine — Design Canon

Source of truth for visual identity. Mirrors the
`submarine-design` skill output from Claude Designer.

## Files

| File | Role |
|---|---|
| `SKILL.md` | Brand essentials in 1 page: name, palette, type, voice |
| `colors_and_type.css` | Drop-in design tokens (cool slate base + mint accent) |
| `icon-glossary.md` | Emoji-as-iconography reference (no custom icon set) |
| `ui-kit-styles.css` | Pixel-faithful CSS for the configure-panel kit |

## How to use

When editing UI code, **mirror tokens from `colors_and_type.css`**
into the relevant stylesheet. Don't import this CSS directly —
the live styles are inlined in `public/configure.html` and
`public/errors.html` for single-request perf.

When the canon updates (operator pastes a fresh design folder),
overwrite these files and re-audit live styles for drift.

## Sync history

- 2026-05-23 — initial canon import. Re-skin from indigo/charcoal
  → cool-slate + mint accent applied across configure.html,
  errors.html, server landing, manifest.js. Wordmark changed
  from "SmartSubs<TR italic>" to "Sub<mint gradient>marine".
