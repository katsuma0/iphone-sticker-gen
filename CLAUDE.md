# Sticker maker

Static web app (no build step): `index.html`, `app.js`, `style.css`. Link `katsuma-theme.css` before `style.css`.

# Design rules (katsuma.ca theme)

- **Look:** a plain document in the voice of a resume. One column, `max-width: 42rem` (`.page`). Tools that need room may use `.page.wide` (64rem). No cards, shadows, gradients, glass, sticky bars or app chrome.
- **Font:** the system sans stack, 16px, line height 1.65. Monospace only for code. No web fonts.
- **Colour:** only the tokens in `:root`. Never write a hex value outside the token block. Light and dark follow `prefers-color-scheme`.
  - Light: bg #FFFFFF, ink #1A1A1A, ink-2 #6E6E6E, rule #E4E4E4, link #1A56A0, wash #F5F5F4
  - Dark: bg #16161D, ink #E6E6E4, ink-2 #9A9A98, rule #2B2B2B, link #85ACDF, wash #1B1B1B
- **Sizes:** h1 1.7rem bold; h2 is a small section label (0.8rem, 600, letter-spacing 0.09em, grey, hairline under it); h3 1rem 600; secondary text 0.875rem in ink-2; footer 0.8125rem.
- **Links:** blue, no underline until hover. The only accent colour is the link colour.
- **Buttons:** outlined in the link colour, 8px radius, 7px 14px padding. `.primary` fills for the one main action on a screen. `.quiet` for secondary.
- **Inputs:** 1px rule border, 8px radius, label above in small grey text.
- **Tables:** hairline rows, small grey headers, numbers right-aligned with tabular figures.
- **Header:** `header.top` with "Home" on the left and text links on the right; current page gets `aria-current="page"`.
- **Footer:** a hairline, then small grey text.
- **Copy:** sentence case everywhere, plain words, first person, no marketing voice, no emoji.

Note: the sticker colour swatches in `app.js` (`COLORS`) are colours drawn into the sticker image, not UI colours, so they are exempt from the token rule.
