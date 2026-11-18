// Enrich wrapped.json with YouTube cover art + audio clips — direct, no server.
//
// Hits InnerTube (youtubei) directly:
//   search (WEB_REMIX) → candidates with videoId + cover art
//   player (ANDROID)   → direct audio/mp4 stream URL (no decipher needed)
// Then: node scripts/fetch-media.mjs
// Writes public/art/*.jpg + public/audio/*.m4a and updates public/wrapped.json.
//
// Matching strategy (same rules as the live server):
//   1. The Last.fm pass stores each top track's ALBUM TITLE (track.getInfo).
//   2. Songs match only when every title word is present in the candidate
//      AND the artist overlaps; album-title agreement scores highest.
//   3. Albums are matched by album-title search with the same word rule.
//   4. No confident match → the Last.fm artwork is downloaded instead
//      (lower res, but the correct cover, never a wrong one).
//
// googlevideo answers Range requests only — every audio fetch sends one.

import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';

const YT_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const MUSIC_CLIENT = {clientName: 'WEB_REMIX', clientVersion: '1.20231219.01.00', hl: 'en', gl: 'US'};
const ANDROID_CLIENT = {clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, hl: 'en', gl: 'US'};
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const FORCE_AUDIO = process.argv.includes('--force-audio');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const words = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[&×✕]/g, ' ')
    // Keep CJK + hangul so Japanese/Korean/Chinese titles match word-wise.
    .replace(/[^a-z0-9 \u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
// Standalone separator runs in the subtitle ("milet | & | MAN WITH A MISSION").
const SEP_RUN = new Set(['•', '·', ',', ';', '&', '+', '×', '✕']);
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

function dl(url, dest, range = false) {
  const args = ['-sL', '--max-time', '120', '-A', UA, '-o', dest];
  if (range) args.push('-H', 'Range: bytes=0-');
  args.push(url);
  execFileSync('curl', args, {stdio: 'pipe'});
}

function clipAudio(src, dest) {
  // 20s clip starting at 0:30 (skips intros, lands near the hook)
  execFileSync(
    'ffmpeg',
    ['-y', '-v', 'error', '-ss', '30', '-i', src, '-t', '20', '-c:a', 'aac', '-b:a', '128k', dest],
    {stdio: 'pipe'},
  );
}

async function ytApi(endpoint, client, body) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`https://www.youtube.com/youtubei/v1/${endpoint}?key=${YT_KEY}&prettyPrint=false`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'User-Agent': UA},
        body: JSON.stringify({context: {client}, ...body}),
      });
      if (res.status === 429) {
        await sleep(2500);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${endpoint}`);
      return res.json();
    } catch (e) {
      if (attempt >= 2) throw e;
      await sleep(900 * (attempt + 1));
    }
  }
}

function parseMusicItems(json) {
  const out = [];
  const sections = json?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]
    ?.tabRenderer?.content?.sectionListRenderer?.contents ?? [];
  for (const s of sections) {
    for (const c of s?.itemSectionRenderer?.contents ?? []) {
      const it = c?.musicResponsiveListItemRenderer;
      if (!it) continue;
      const flex = it.flexColumns ?? [];
      const titleRuns = flex[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [];
      const title = titleRuns.map((r) => r?.text ?? '').join('').trim();
      if (!title) continue;
      const sub = ((flex[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [])
        .map((r) => (r?.text ?? '').trim()).filter((t) => t && !SEP_RUN.has(t)));
      const parts = sub.slice(1);
      let durationSec = 0;
      const meta = [];
      for (const p of parts) {
        const m = p.match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/);
        if (m) {
          durationSec = m[3] ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : (+m[1]) * 60 + (+m[2]);
        } else if (/plays|views|subscribers|audience|followers/i.test(p)) {
          continue;
        } else {
          meta.push(p);
        }
      }
      const vid = it?.overlay?.musicItemThumbnailOverlayRenderer?.content
        ?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId
        ?? titleRuns.map((r) => r?.navigationEndpoint?.watchEndpoint?.videoId).find(Boolean);
      const thumbs = it?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
      const image = thumbs.slice().sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
      if (!vid && !image) continue;
      out.push({videoId: vid, title, artist: meta[0] ?? '', album: meta.slice(1).join(' '),
        credits: meta.join(' '), durationSec, image});
    }
  }
  return out;
}

async function searchMusic(title, artist) {
  // Pool every variant: result order shuffles run to run, and the right
  // upload is sometimes only in variant 2 or 3. Dedupe, most-specific first.
  const seen = new Set();
  const items = [];
  for (const q of queryVariants(title, artist)) {
    try {
      for (const it of parseMusicItems(await ytApi('search', MUSIC_CLIENT, {query: sanitizeQuery(q)}))) {
        const key = it.videoId || `art:${it.image}`;
        if (key && !seen.has(key)) { seen.add(key); items.push(it); }
      }
      if (items.length >= 25) break;
    } catch { /* next variant */ }
  }
  return items;
}

async function audioForVideo(videoId) {
  try {
    const p = await ytApi('player', ANDROID_CLIENT, {videoId});
    if (p?.playabilityStatus?.status !== 'OK') return undefined;
    const fmts = ((p?.streamingData?.adaptiveFormats) ?? [])
      .filter((f) => (f.mimeType ?? '').startsWith('audio/') && f.url);
    if (!fmts.length) return undefined;
    fmts.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
    return fmts.find((f) => (f.mimeType ?? '').includes('audio/mp4'))?.url ?? fmts[0].url;
  } catch {
    return undefined;
  }
}

// "Stateside + Zara Larsson" on Last.fm is just "Stateside" on YouTube
// Music, with Zara in the credits. The core before a collab/feat marker is
// what's required; the rest must still show up in the title or credits.
function splitTitleCore(title) {
  let core = String(title || ''), extra = '';
  const plus = core.split(/\s+[+×✕]\s+/);
  if (plus.length > 1) { core = plus[0]; extra += ' ' + plus.slice(1).join(' '); }
  const feat = core.split(/\s*[([]\s*(?:feat\.?|ft\.?|featuring)\b/i);
  if (feat.length > 1) { extra += ' ' + feat.slice(1).join(' '); core = feat[0]; }
  else {
    const f2 = core.split(/\s+(?:feat\.?|ft\.?|featuring)\b/i);
    if (f2.length > 1) { extra += ' ' + f2.slice(1).join(' '); core = f2[0]; }
  }
  core = core.replace(/[([]\s*$/, '').trim();
  if (!core) core = String(title || '');
  return {core, extra};
}

const DERIVATIVE_WORDS = ['karaoke', 'instrumental', 'tribute', 'cover', 'remix', 'sped', 'slowed', 'reverb', '8d', 'lofi'];
function scoreSong(wantTitle, wantArtist, wantAlbum, cand) {
  const {core, extra} = splitTitleCore(wantTitle);
  const tw = words(core);
  const cw = words(cand.title);
  if (!tw.length) return 0;
  const titleHit = tw.filter((w) => cw.includes(w)).length / tw.length;
  if (titleHit < 1) return 0; // every core title word must be present — no random covers
  const hay = words(cand.credits ?? cand.artist);
  const aw = words(wantArtist);
  const artistHit = aw.length ? aw.filter((w) => hay.includes(w)).length / aw.length : 0;
  const extraW = words(extra);
  if (extraW.length) {
    const pool = new Set([...cw, ...hay]);
    const cov = extraW.filter((w) => pool.has(w)).length / extraW.length;
    if (cov < 0.5) return 0.2;
  }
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
  if ((cand.durationSec ?? 0) > 900 && !/mix|loop|hour|sleep/i.test(wantTitle)) score -= 0.3;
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
      const list = (await searchMusic(t.title, t.artist)).filter((c) => c.videoId);
      // The pooled variants are already capped — score all of them.
      const ranked = list
        .map((c) => ({c, s: scoreSong(t.title, t.artist, t.album, c)}))
        .filter((x) => x.s >= 0.6)
        .sort((a, b) => b.s - a.s);
      const best = (ranked.find(({c}) => !c.image || claimArt(c.image, t.album)) ?? ranked[0] ?? {}).c;
      const bestScore = ranked.length ? ranked[0].s : 0;
      if (best && bestScore >= 0.6) {
        if (best.image) {
          const artPath = `public/art/track-${i}.jpg`;
          dl(best.image, artPath);
          if (existsSync(artPath)) t.art = `art/track-${i}.jpg`;
        }
        // Feature scope: the first 12 tracks get audio clips (the film's
        // mixtape plays roughly one clip per chapter); the rest get art only.
        if (i < 12 && (!t.audio || !existsSync(`public/${t.audio}`) || FORCE_AUDIO)) {
          for (const cand of ranked.slice(0, 3)) {
            if (!cand.c.videoId) continue;
            try {
              const url = await audioForVideo(cand.c.videoId);
              if (!url) continue;
              const tmp = `public/audio/.track-${i}-full.m4a`;
              dl(url, tmp, true);
              if (existsSync(tmp)) {
                clipAudio(tmp, `public/audio/track-${i}.m4a`);
                execFileSync('rm', ['-f', tmp]);
                t.audio = `audio/track-${i}.m4a`;
                break;
              }
            } catch { /* next candidate */ }
          }
        }
        console.log(`track ${i}: "${best.title}" score=${bestScore.toFixed(2)} (album: ${best.album || '—'})`);
      } else if (t.lfmImage) {
        const artPath = `public/art/track-${i}.jpg`;
        dl(t.lfmImage, artPath);
        if (existsSync(artPath)) t.art = `art/track-${i}.jpg`;
        console.log(`track ${i}: no confident match (best=${bestScore.toFixed(2)}) — using Last.fm art`);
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
      const cands = (await searchMusic(a.title, a.artist)).filter((c) => c.image);
      const aw = words(a.artist);
      const tw = words(a.title);
      const hits = cands.filter((c) => {
        const cw = words(c.title);
        const artistOk = aw.length ? aw.some((w) => words(c.credits ?? c.artist).includes(w)) : true;
        return tw.length > 0 && tw.every((w) => cw.includes(w)) && artistOk;
      });
      const hit = hits.find((c) => !c.image || claimArt(c.image, a.title)) ?? hits[0];
      if (hit?.image) {
        const artPath = `public/art/album-${i}.jpg`;
        dl(hit.image, artPath);
        if (existsSync(artPath)) a.art = `art/album-${i}.jpg`;
        console.log(`album ${i}: "${hit.title}" — ${hit.artist}`);
      } else if (a.lfmImage) {
        const artPath = `public/art/album-${i}.jpg`;
        dl(a.lfmImage, artPath);
        if (existsSync(artPath)) a.art = `art/album-${i}.jpg`;
        console.log(`album ${i}: no match — using Last.fm art`);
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
