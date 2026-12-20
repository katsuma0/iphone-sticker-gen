# Sticker maker

A small web app for making iMessage stickers on your iPhone — no app install, no account, everything runs on-device.

- **Upload** a photo or GIF (a GIF comes out as an animated GIF with the background removed)
- **Remove the background** automatically (in-browser model), with a strength slider
- **Touch up**: tap to remove or add back a chunk of similar colour, or draw to remove or add back; pinch to zoom; undo
- **Optional white outline**, off by default
- **Export** a trimmed, transparent PNG: save to Photos, copy, or download. Stickers are kept in a local library.

## Add a sticker to Messages (iOS 17+)
1. Make a sticker → **Save to Photos / Share** → **Save Image**
2. Messages → **＋** → **Stickers** → big **＋** tile → pick the saved image → **Add Sticker**

Because the background is already transparent, iOS picks it up cleanly every time.

## Run it
It's a static site (no build step). Host the folder on any HTTPS host (GitHub Pages, Netlify, Vercel…) — HTTPS is needed for sharing/clipboard. Locally:

```bash
python3 -m http.server 8000
```

On iPhone, open the site in Safari → Share → **Add to Home Screen** to use it like an app.
