import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { resolveMediaUrl, userAgent } from './player.ts';
import { playerData, watchUrl, type Track } from './scraper.ts';
import { crawl, CrawlQueueFull, relatedVideos } from './crawler.ts';

type Format = 'mp4' | 'mp3';

const MAX_BYTES = 250 * 1024 * 1024;
const unavailable = 'Aucun flux téléchargeable n’est disponible pour cette vidéo.';
const configuredRepo = process.env.GITHUB_REPOSITORY ?? '';
const githubRepo = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(configuredRepo) &&
  !['.', '..'].includes(configuredRepo.split('/')[1]) ? configuredRepo : '';
const page = (await readFile(new URL('./index.html', import.meta.url), 'utf8'))
  .replace('<!-- github-star -->', githubRepo ? `<a class="github-star" href="https://github.com/${githubRepo}"
    target="_blank" rel="noopener noreferrer" aria-label="Ouvrir le dépôt GitHub pour lui donner une étoile">
    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3z"/></svg>
    <span>GitHub Star</span></a>` : '');
let active = 0;

export function videoId(link: string | null): string | null {
  if (!link) return null;
  let url: URL;
  try { url = new URL(link); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol)) return null;
  let id: string | null | undefined;
  if (url.hostname === 'youtu.be') id = url.pathname.slice(1);
  if (['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(url.hostname)) {
    id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/shorts\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

function mediaUrl(value: string | URL | null): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        url.hostname.endsWith('.googlevideo.com') && url.pathname === '/videoplayback') return url;
  } catch {}
  return null;
}

function trackUrl(track: Track): URL | null {
  const cipher = new URLSearchParams(track.signatureCipher ?? track.cipher);
  return mediaUrl(track.url ?? cipher.get('url'));
}

class RetryableDownload extends Error {}

async function fetchResource(url: URL, options: RequestInit & { signal: AbortSignal }, message: string): Promise<Response> {
  try {
    return await fetch(url, options);
  } catch (issue) {
    options.signal.throwIfAborted();
    throw new RetryableDownload(message, { cause: issue });
  }
}

async function fetchMedia(url: URL, signal: AbortSignal): Promise<{ response: Response; body: NonNullable<Response['body']> }> {
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetchResource(url, {
      redirect: 'manual', signal, headers: { 'user-agent': userAgent }
    }, 'La connexion au serveur vidéo a été interrompue.');
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) break;
      const redirect = mediaUrl(new URL(location, url));
      if (!redirect) break;
      url = redirect;
      continue;
    }
    if (response.status === 200 && response.body) return { response, body: response.body };
    await response.body?.cancel();
    const message = 'YouTube a refusé la récupération du flux (HTTP ' + response.status + ').';
    if ([401, 403, 404, 408, 410, 429].includes(response.status) || response.status >= 500) {
      throw new RetryableDownload(message);
    }
    throw new Error(message);
  }
  throw new RetryableDownload('Le serveur vidéo a renvoyé une redirection inutilisable.');
}

async function save(track: Track, path: string, html: string, signal: AbortSignal): Promise<void> {
  const cipher = new URLSearchParams(track.signatureCipher ?? track.cipher);
  const source = trackUrl(track);
  if (!source) throw new Error(unavailable);
  let url: URL;
  try {
    url = await resolveMediaUrl(source, cipher, html, signal);
  } catch (issue) {
    signal.throwIfAborted();
    throw new RetryableDownload(
      issue instanceof TypeError ? 'La connexion au lecteur YouTube a été interrompue.' : issue instanceof Error ? issue.message : 'Le traitement du lecteur YouTube a échoué.',
      { cause: issue }
    );
  }
  const { response, body } = await fetchMedia(url, signal);
  let bytes = 0;
  let exceedsLimit = false;
  const limit = new Transform({
    transform(chunk, encoding, done) {
      bytes += chunk.length;
      exceedsLimit = bytes > MAX_BYTES;
      done(exceedsLimit ? new Error('Ce fichier dépasse la limite de 250 Mo.') : null, chunk);
    }
  });
  try {
    await pipeline(body, limit, createWriteStream(path), { signal });
  } catch (issue) {
    signal.throwIfAborted();
    if (exceedsLimit || ['ENOSPC', 'EACCES', 'EIO', 'EMFILE', 'EROFS'].includes((issue as NodeJS.ErrnoException | undefined)?.code ?? '')) throw issue;
    throw new RetryableDownload('Le flux vidéo a été interrompu pendant le transfert.', { cause: issue });
  }
  const expected = Number(response.headers.get('content-length'));
  if (!bytes || (expected > 0 && bytes !== expected)) {
    throw new RetryableDownload('Le serveur vidéo a renvoyé un fichier incomplet.');
  }
}

function transcode(args: string[], signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.env.FFMPEG_PATH || 'ffmpeg',
      ['-nostdin', '-v', 'error', ...args], { signal, stdio: 'ignore' });
    child.on('error', error => reject((error as NodeJS.ErrnoException).code === 'ENOENT'
      ? new Error('FFmpeg doit être installé sur le serveur.') : error));
    child.on('close', code => code === 0 ? resolve() : reject(new Error('La conversion a échoué.')));
  });
}

async function prepare(id: string, format: Format, dir: string, signal: AbortSignal, attempt: number) {
  const pageUrl = watchUrl(id);
  if (attempt) pageUrl.searchParams.set('_', String(Date.now()));
  const response = await fetchResource(pageUrl, {
    signal, redirect: 'error',
    headers: { 'accept-language': 'en-US,en;q=0.8', 'user-agent': userAgent }
  }, 'Impossible de joindre la page YouTube depuis le serveur.');
  if (!response.ok) {
    await response.body?.cancel();
    const message = 'Impossible de lire la page YouTube (HTTP ' + response.status + ').';
    if (response.status === 429 || response.status >= 500) throw new RetryableDownload(message);
    throw new Error(message);
  }
  let html: string;
  try {
    html = await response.text();
  } catch (issue) {
    signal.throwIfAborted();
    throw new RetryableDownload('La réception de la page YouTube a été interrompue.', { cause: issue });
  }
  const result = playerData(html);
  if (!result) throw new RetryableDownload('Les données du lecteur sont absentes de la page YouTube.');
  const streams = result?.streamingData;
  const combined = (streams?.formats ?? []).filter(track =>
    /^video\/mp4/.test(track.mimeType) && trackUrl(track))
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0];
  const adaptive = (streams?.adaptiveFormats ?? []).filter(track => trackUrl(track));
  const audio = adaptive.filter(track => /^audio\//.test(track.mimeType))
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];
  const video = adaptive.filter(track => /^video\/mp4/.test(track.mimeType))
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0];
  const output = join(dir, 'media.' + format);
  if (format === 'mp4' && combined && (!audio || !video || (combined.height ?? 0) >= (video.height ?? 0))) {
    await save(combined, output, html, signal);
  } else if (format === 'mp4' && audio && video) {
    const picture = join(dir, 'video');
    const sound = join(dir, 'audio');
    await save(video, picture, html, signal);
    await save(audio, sound, html, signal);
    await transcode(['-i', picture, '-i', sound, '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy', '-c:a', 'aac', '-movflags', '+faststart', output], signal);
  } else if (format === 'mp3' && (audio || combined)) {
    const source = join(dir, 'audio');
    await save(audio || combined, source, html, signal);
    await transcode(['-i', source, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', output], signal);
  } else {
    throw new Error(unavailable);
  }
  return { output, title: result?.videoDetails?.title ?? id };
}

async function prepareWithRetry(id: string, format: Format, dir: string, signal: AbortSignal) {
  const pauses = [700, 1600];
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await prepare(id, format, dir, signal, attempt);
    } catch (issue) {
      if (!(issue instanceof RetryableDownload) || attempt >= pauses.length || signal.aborted) throw issue;
      console.warn('Nouvel essai YouTube %s/%s (%s) : %s', attempt + 2, pauses.length + 1, format, issue.message);
      await delay(pauses[attempt], undefined, { signal });
    }
  }
}

function error(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ message }));
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page);
  }
  if (req.method === 'GET' && url.pathname === '/metadata') {
    if (req.headers['sec-fetch-site'] === 'cross-site') return error(res, 403, 'Requête refusée.');
    const id = videoId(url.searchParams.get('url'));
    if (!id) return error(res, 400, 'Collez un lien de vidéo YouTube valide.');
    try {
      const metadata = await crawl(id);
      if (res.destroyed) return;
      if (!metadata) return error(res, 404, 'Métadonnées indisponibles.');
      const payload = url.searchParams.get('related') === '1' ? await relatedVideos(metadata.relatedIds) : metadata;
      if (res.destroyed) return;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      return res.end(JSON.stringify(payload));
    } catch (issue) {
      if (!res.destroyed) return error(res, issue instanceof CrawlQueueFull ? 429 : 502, 'Aperçu indisponible.');
      return;
    }
  }
  if (req.method !== 'POST' || url.pathname !== '/download') return error(res, 404, 'Page introuvable.');
  if (req.headers['sec-fetch-site'] === 'cross-site') return error(res, 403, 'Requête refusée.');
  const id = videoId(url.searchParams.get('url'));
  const format = url.searchParams.get('format');
  if (!id || (format !== 'mp4' && format !== 'mp3')) return error(res, 400, 'Collez un lien de vidéo YouTube valide.');
  if (active >= 2) return error(res, 429, 'Le serveur est occupé. Réessayez dans un instant.');
  const cancel = new AbortController();
  res.once('close', () => cancel.abort());
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(180_000)]);
  let dir: string | undefined;
  active += 1;
  try {
    dir = await mkdtemp(join(tmpdir(), 'yt-media-'));
    const { output, title } = await prepareWithRetry(id, format, dir, signal);
    const file = await stat(output);
    if (!file.size || file.size > MAX_BYTES) throw new Error('Le fichier final est vide ou dépasse 250 Mo.');
    const name = title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 100).toWellFormed();
    res.writeHead(200, {
      'Content-Type': format === 'mp4' ? 'video/mp4' : 'audio/mpeg',
      'Content-Length': file.size,
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name + '.' + format).replace(/'/g, '%27')
    });
    await pipeline(createReadStream(output), res, { signal });
  } catch (issue) {
    if (!res.headersSent && !res.destroyed) error(res, 422, signal.aborted ? 'Le traitement a expiré.' : issue instanceof Error ? issue.message : 'Le téléchargement a échoué.');
  } finally {
    active -= 1;
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}).listen(Number(process.env.PORT ?? 4173), '127.0.0.1', () => {
  console.log('Convertisseur disponible sur http://127.0.0.1:' + (process.env.PORT ?? 4173));
});
