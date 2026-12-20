# Sticker Studio

A tiny web app for making iMessage stickers on your iPhone — no app install, no account, everything runs on-device.

- **Upload** a photo, GIF, video or Live Photo
- **Remove background** automatically (in-browser AI), or keep it
- **Edit**: drag / pinch / rotate, erase & restore brush, white sticker border, shadow, circle/square badge, captions, brightness/contrast/saturation, flip
- **Export** a transparent PNG (or animated GIF) → Save to Photos, Copy, or Download
- Your stickers are kept in a local library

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
