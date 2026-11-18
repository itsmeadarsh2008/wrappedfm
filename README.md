# wrappedfm

Make Wrapped Videos using your scrobbling services. A Remotion film (9:16 vertical, 1080×1920, 35s) fed by Last.fm scrobbles — neon-gradient Spotify-Wrapped aesthetic with [Unbounded](https://fonts.google.com/specimen/Unbounded) display type + [Space Grotesk](https://fonts.google.com/specimen/Space+Grotesk) body, both from Google Fonts.

## Quick start (offline demo)

```bash
npm install
npx remotion studio          # preview + tweak in the browser
npx remotion still WrappedFilm out-still.png --frame=100
npx remotion render WrappedFilm out/wrapped-demo.mp4
```

## Live data for `itsmeadarsh`

1. Create a Last.fm API key: https://www.last.fm/api/account/create
2. Copy env and fill it in:
```bash
cp .env.example .env   # LASTFM_USER=itsmeadarsh, LASTFM_API_KEY=...
```
3. Fetch + render:
```bash
npm run fetch            # writes public/wrapped.json
npm run render           # renders out/wrapped-itsmeadarsh.mp4 with live data
```

Without a key the film renders fully offline on `src/data/demoWrapped.ts`.

## Film structure

7 scenes × 5s (`src/WrappedFilm.tsx`, `SCENE_LEN = 150`):

| # | Scene | Content |
|---|-------|---------|
| 1 | Intro | Hey `user`, your year in sound |
| 2 | Minutes | Count-up of minutes + scrobbles |
| 3 | Artists | Top 5 artists, staggered glass rows |
| 4 | Tracks | Top 5 tracks + spinning vinyl |
| 5 | Albums | Top 4 albums, gradient artwork cards |
| 6 | Clock | 24-bar listening clock + peak hour |
| 7 | Outro | Genre pills + sign-off |

Design tokens live in `src/theme.ts`. Last.fm fetching in `scripts/fetch-lastfm.mjs` (`user.getTopArtists/Tracks/Albums`, `user.getRecentTracks` for the clock, `artist.getTopTags` for genres).
