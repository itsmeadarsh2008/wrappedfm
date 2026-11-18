// Enrich wrapped.json with JioSaavn artwork + audio clips — direct, no server.
//
// Hits JioSaavn directly (endpoints per cyberboysumanjay/JioSaavnAPI):
//   autocomplete.get  → candidate song/album ids
//   song.getDetails   → full details incl. encrypted_media_url + 500px art
// Then:  node scripts/fetch-saavn.mjs
// Writes public/art/*.jpg + public/audio/*.m4a and updates public/wrapped.json.
//
// Matching strategy (v2 — fixes the "random playlist cover" bug):
//   1. The Last.fm pass stores each top track's ALBUM TITLE (track.getInfo).
//   2. Songs are matched only when every title word is present in the
//      candidate AND the artist overlaps; an album-title agreement scores
//      highest. A cover is never taken from a weak match.
//   3. Albums are searched by their album title via the JioSaavn autocomplete
//      endpoint and require the same word rule.
//   4. No confident match → the correct Last.fm artwork is downloaded
//      instead (lower res, but the right cover, never a wrong one).
//
// Audio: encrypted_media_url is DES/ECB-decrypted with key 38346591
// (same as the reference implementation). Requires OpenSSL legacy provider:
//   NODE_OPTIONS=--openssl-legacy-provider (see package.json fetch:saavn).

import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';

const AUTOCOMPLETE =
  'https://www.jiosaavn.com/api.php?__call=autocomplete.get&_format=json&_marker=0&cc=in&includeMetaTags=1&query=';
const SONG_DETAILS =
  'https://www.jiosaavn.com/api.php?__call=song.getDetails&cc=in&_marker=0%3F_marker%3D0&_format=json&pids=';
const FORCE_AUDIO = process.argv.includes('--force-audio');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = {'User-Agent': 'Mozilla/5.0', Referer: 'https://www.jiosaavn.com/'};
const words = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[&×✕]/g, ' ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
const sanitizeQuery = (s) =>
  String(s || '')
    .replace(/[&]/g, ' and ')
    .replace(/[×✕]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const queryVariants = (title, artist) => {
  const a0 = sanitizeQuery(artist);
  const first = a0.split(' ').filter(Boolean)[0] ?? '';
  return [...new Set([`${title} ${a0}`, `${title}`, first ? `${title} ${first}` : `${title}`])]
    .map((s) => s.trim())
    .filter(Boolean);
};
const big500 = (u) => String(u || '').replace(/150x150/g, '500x500').replace(/50x50/g, '500x500');
const unesc = (s) =>
  String(s ?? '')
    .replace(/&quot;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#039;/g, "'");

function dl(url, dest) {
  execFileSync('curl', ['-sL', '--max-time', '60', '-A', 'Mozilla/5.0', '-o', dest, url], {stdio: 'pipe'});
}

function clipAudio(src, dest) {
  // 20s clip starting at 0:30 (skips intros, lands near the hook)
  execFileSync(
    'ffmpeg',
    ['-y', '-v', 'error', '-ss', '30', '-i', src, '-t', '20', '-c:a', 'aac', '-b:a', '128k', dest],
    {stdio: 'pipe'},
  );
}

async function fetchJson(url) {
  const res = await fetch(url, {headers: UA});
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.slice(0, 80)}`);
  const text = await res.text();
  // jiosaavn occasionally nests JSON in JS; parse defensively
  return JSON.parse(text.replace(/\(From "([^"]+)"\)/g, "(From '$1')"));
}

// DES/ECB decrypt with key 38346591 (reference implementation parity).
// Returns the _96 mp4 URL; caller upgrades to _320/_160.
function decryptUrl(enc) {
  const decipher = crypto.createDecipheriv('des-ecb', Buffer.from('38346591', 'utf8'), null);
  decipher.setAutoPadding(true);
  let out = decipher.update(Buffer.from(String(enc).trim(), 'base64'), undefined, 'utf8');
  out += decipher.final('utf8');
  return out;
}

function mediaFromDetails(d) {
  try {
    if (!d?.encrypted_media_url) return d?.media_preview_url;
    let url = decryptUrl(d.encrypted_media_url);
    // Reference behavior: _96 → _320, downgrade when not 320kbps.
    if (d['320kbps'] === 'true') url = url.replace('_96.mp4', '_320.mp4');
    else url = url.replace('_96.mp4', '_160.mp4');
    return url;
  } catch {
    // DES unavailable (no legacy provider?) → fall back to preview stream.
    return d?.media_preview_url;
  }
}

async function songDetailsByIds(ids) {
  if (!ids.length) return [];
  const data = await fetchJson(`${SONG_DETAILS}${encodeURIComponent(ids.join(','))}`);
  return ids.map((id) => data?.[id]).filter(Boolean).map((d) => ({
    id: d.id,
    song: unesc(d.song),
    album: unesc(d.album),
    singers: unesc(d.singers),
    primary_artists: unesc(d.primary_artists),
    music: unesc(d.music),
    image: big500(d.image),
    media_url: mediaFromDetails(d),
  }));
}

async function searchSongs(title, artist) {
  let cands = [];
  for (const q of queryVariants(title, artist)) {
    const direct = await fetchJson(`${AUTOCOMPLETE}${encodeURIComponent(sanitizeQuery(q))}`);
    cands = direct?.songs?.data ?? [];
    if (cands.length) break;
  }
  const ids = cands.slice(0, 10).map((s) => s.id).filter(Boolean);
  const detailed = await songDetailsByIds(ids);
  if (detailed.length) return {src: 'direct+details', list: detailed};
  // Fallback: autocomplete-only (art usable, no playable audio).
  return {
    src: 'direct',
    list: cands.map((s) => ({
      song: unesc(s.title),
      album: unesc(s.album),
      singers: unesc(s.more_info?.primary_artists ?? s.subtitle ?? ''),
      primary_artists: unesc(s.more_info?.primary_artists ?? ''),
      music: '',
      image: big500(s.image),
      media_url: undefined,
    })),
  };
}

async function searchAlbums(title, artist) {
  let albums = [];
  for (const q of queryVariants(title, artist)) {
    const direct = await fetchJson(`${AUTOCOMPLETE}${encodeURIComponent(sanitizeQuery(q))}`);
    albums = direct?.albums?.data ?? [];
    if (albums.length) break;
  }
  return albums.map((a) => ({
    title: unesc(a.title),
    artist: unesc(a.subtitle ?? a.music ?? a.more_info?.music ?? ''),
    image: big500(a.image),
  }));
}

const DERIVATIVE_WORDS = ['karaoke', 'instrumental', 'tribute', 'cover', 'remix', 'sped', 'slowed', 'reverb', '8d', 'lofi'];
function scoreSong(wantTitle, wantArtist, wantAlbum, cand) {
  const tw = words(wantTitle);
  const cw = words(cand.song || cand.title);
  if (!tw.length) return 0;
  const titleHit = tw.filter((w) => cw.includes(w)).length / tw.length;
  if (titleHit < 1) return 0; // every title word must be present — no random covers
  const hay = words([cand.singers, cand.primary_artists, cand.music].filter(Boolean).join(' '));
  const aw = words(wantArtist);
  const artistHit = aw.length ? aw.filter((w) => hay.includes(w)).length / aw.length : 0;
  const albumHit = wantAlbum
    ? (() => {
        const a1 = words(wantAlbum);
        const a2 = words(cand.album);
        return a1.length ? a1.filter((w) => a2.includes(w)).length / a1.length : 0;
      })()
    : 0;
  let score = titleHit * 0.5 + artistHit * 0.28 + albumHit * 0.22;
  // Prefer the original over karaoke/instrumental/tribute uploads: penalize
  // derivative markers the wanted title doesn't ask for, plus wordy extras.
  const wantW = new Set(tw);
  const extraDerivative = cw.filter((w) => !wantW.has(w) && DERIVATIVE_WORDS.includes(w));
  if (extraDerivative.length) score -= 0.4;
  const extraWords = Math.max(0, cw.length - tw.length - 2);
  score -= Math.min(0.12, extraWords * 0.02);
  return score;
}

async function main() {
  const raw = JSON.parse(readFileSync('public/wrapped.json', 'utf8'));
  const data = raw.data;
  mkdirSync('public/art', {recursive: true});
  mkdirSync('public/audio', {recursive: true});

  // ── Tracks: art (strict match) + audio ──────────────────────────────────
  // An artwork URL claimed by one album must not dress a different album.
  const usedArt = new Map();
  const claimArt = (url, album) => {
    if (!url) return false;
    if (!usedArt.has(url)) {
      usedArt.set(url, album);
      return true;
    }
    return usedArt.get(url) === album;
  };
  for (let i = 0; i < data.topTracks.length; i++) {
    const t = data.topTracks[i];
    try {
      const {list} = await searchSongs(t.title, t.artist);
      // Analysis pool is wide (topTracks has 15 entries) — search deep for art.
      const ranked = list.slice(0, 15)
        .map((c) => ({c, s: scoreSong(t.title, t.artist, t.album, c)}))
        .filter((x) => x.s >= 0.6)
        .sort((a, b) => b.s - a.s);
      const best = (ranked.find(({c}) => !c.image || claimArt(c.image, t.album)) ?? ranked[0] ?? {}).c;
      const bestScore = ranked.length ? ranked[0].s : 0;
      if (best && bestScore >= 0.6) {
        if (best.image) {
          const artPath = `public/art/track-${i}.jpg`;
          dl(big500(best.image), artPath);
          if (existsSync(artPath)) t.art = `art/track-${i}.jpg`;
        }
        // Feature scope: the first 12 tracks get audio clips (the film's
        // mixtape plays roughly one clip per chapter); the rest get art only.
        if (best.media_url && i < 12 && (!t.audio || !existsSync(`public/${t.audio}`) || FORCE_AUDIO)) {
          const tmp = `public/audio/.track-${i}-full.m4a`;
          dl(best.media_url, tmp);
          if (existsSync(tmp)) {
            clipAudio(tmp, `public/audio/track-${i}.m4a`);
            execFileSync('rm', ['-f', tmp]);
            t.audio = `audio/track-${i}.m4a`;
          }
        }
        console.log(`track ${i}: "${best.song || best.title}" score=${bestScore.toFixed(2)} (album: ${best.album ?? '—'})`);
      } else if (t.lfmImage) {
        const artPath = `public/art/track-${i}.jpg`;
        dl(t.lfmImage, artPath);
        if (existsSync(artPath)) t.art = `art/track-${i}.jpg`;
        console.log(`track ${i}: no confident saavn match (best=${bestScore.toFixed(2)}) — using Last.fm art`);
      } else {
        console.log(`track ${i}: no match and no Last.fm fallback (best=${bestScore.toFixed(2)})`);
      }
    } catch (e) {
      console.log(`track ${i}: ${e.message}`);
    }
    await sleep(900);
  }

  // ── Albums: art by album-title search ────────────────────────────────────
  for (let i = 0; i < data.topAlbums.length; i++) {
    const a = data.topAlbums[i];
    try {
      const cands = await searchAlbums(a.title, a.artist);
      const aw = words(a.artist);
      const tw = words(a.title);
      const hits = cands.filter((c) => {
        const cw = words(c.title);
        const artistOk = aw.length ? aw.some((w) => words(c.artist).includes(w)) : true;
        return tw.length > 0 && tw.every((w) => cw.includes(w)) && artistOk;
      });
      const hit = hits.find((c) => !c.image || claimArt(c.image, a.title)) ?? hits[0];
      if (hit?.image) {
        const artPath = `public/art/album-${i}.jpg`;
        dl(big500(hit.image), artPath);
        if (existsSync(artPath)) a.art = `art/album-${i}.jpg`;
        console.log(`album ${i}: "${hit.title}" — ${hit.artist}`);
      } else if (a.lfmImage) {
        const artPath = `public/art/album-${i}.jpg`;
        dl(a.lfmImage, artPath);
        if (existsSync(artPath)) a.art = `art/album-${i}.jpg`;
        console.log(`album ${i}: no saavn match — using Last.fm art`);
      } else {
        console.log(`album ${i}: no match`);
      }
    } catch (e) {
      console.log(`album ${i}: ${e.message}`);
    }
    await sleep(700);
  }

  // ── Artists: reuse their top track's art + audio as the portrait clip ───
  for (const a of data.topArtists) {
    const name = words(a.name);
    const match = data.topTracks.find((t) => {
      const tw = words(t.artist);
      return tw.length > 0 && name.some((w) => tw.includes(w));
    });
    if (match) {
      a.art = match.art;
      a.audio = match.audio;
    }
  }

  // lfmImage was scaffolding for this pass; don't ship it into the film data
  for (const t of data.topTracks) delete t.lfmImage;
  for (const a of data.topAlbums) delete a.lfmImage;

  writeFileSync('public/wrapped.json', JSON.stringify({data}, null, 2));
  console.log('Enriched public/wrapped.json');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
