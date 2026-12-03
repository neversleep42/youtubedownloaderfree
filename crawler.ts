import { setTimeout as delay } from 'node:timers/promises';
import { playerData, watchUrl } from './scraper.ts';

interface VideoMetadata {
  id: string;
  title: string;
  author: string | null;
  durationSeconds: number | null;
  relatedIds: string[];
}

interface Job {
  id: string;
  seed: boolean;
  resolve: (value: VideoMetadata | null) => void;
  reject: (error: unknown) => void;
}

const CACHE_TTL = 15 * 60_000;
const CACHE_LIMIT = 128;
const QUEUE_LIMIT = 20;
const GAP_MS = 850;
const RELATED_LIMIT = 3;
const cache = new Map<string, { expires: number; value: VideoMetadata | null }>();
const pending = new Map<string, { job: Job; promise: Promise<VideoMetadata | null> }>();
const queue: Job[] = [];
let running = false;
let nextFetchAt = 0;

export class CrawlQueueFull extends Error {}

async function inspect(id: string): Promise<VideoMetadata | null> {
  const remaining = nextFetchAt - Date.now();
  if (remaining > 0) await delay(remaining);
  nextFetchAt = Date.now() + GAP_MS;

  const url = watchUrl(id);
  url.hostname = 'www.youtube.com';
  const response = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
    headers: { 'accept-language': 'en-US,en;q=0.8' }
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('YouTube a refusé la lecture de la page.');
  }

  const html = await response.text();
  const details = playerData(html)?.videoDetails;
  if (!details || typeof details.title !== 'string' || !details.title) return null;
  const duration = Number(details.lengthSeconds);
  const related = new Set<string>();
  for (const match of html.matchAll(/"(?:compactVideoRenderer|videoRenderer)"\s*:\s*\{\s*"videoId"\s*:\s*"([\w-]{11})"|"contentId"\s*:\s*"([\w-]{11})"\s*,\s*"contentType"\s*:\s*"LOCKUP_CONTENT_TYPE_VIDEO"/g)) {
    const candidate = match[1] ?? match[2];
    if (candidate !== id) related.add(candidate);
    if (related.size === RELATED_LIMIT) break;
  }
  return {
    id,
    title: details.title,
    author: typeof details.author === 'string' ? details.author : null,
    durationSeconds: Number.isSafeInteger(duration) && duration > 0 ? duration : null,
    relatedIds: [...related]
  };
}

function cached(id: string) {
  const entry = cache.get(id);
  if (entry && entry.expires > Date.now()) return entry;
  cache.delete(id);
  return undefined;
}

function remember(id: string, value: VideoMetadata | null) {
  cache.delete(id);
  cache.set(id, { value, expires: Date.now() + (value ? CACHE_TTL : 60_000) });
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
}

function enqueue(id: string, seed: boolean): Promise<VideoMetadata | null> {
  const hit = cached(id);
  if (hit) {
    if (seed && hit.value) discover(hit.value);
    return Promise.resolve(hit.value);
  }

  const existing = pending.get(id);
  if (existing) {
    if (seed && !existing.job.seed) {
      existing.job.seed = true;
      const index = queue.indexOf(existing.job);
      if (index >= 0) queue.unshift(...queue.splice(index, 1));
    }
    return existing.promise;
  }
  if (queue.length >= QUEUE_LIMIT) return Promise.reject(new CrawlQueueFull());

  const { promise, resolve, reject } = Promise.withResolvers<VideoMetadata | null>();
  const job = { id, seed, resolve, reject };
  if (seed) queue.unshift(job);
  else queue.push(job);
  pending.set(id, { job, promise });
  void drain();
  return promise;
}

function discover(metadata: VideoMetadata) {
  for (const id of metadata.relatedIds) {
    if (!cached(id) && !pending.has(id)) void enqueue(id, false).catch(() => undefined);
  }
}

async function drain() {
  if (running) return;
  running = true;
  try {
    let job: Job | undefined;
    while ((job = queue.shift())) {
      try {
        const metadata = await inspect(job.id);
        remember(job.id, metadata);
        job.resolve(metadata);
        if (job.seed && metadata) discover(metadata);
      } catch (issue) {
        job.reject(issue);
      } finally {
        pending.delete(job.id);
      }
    }
  } finally {
    running = false;
  }
}

export function crawl(id: string): Promise<VideoMetadata | null> {
  if (!/^[\w-]{11}$/.test(id)) return Promise.reject(new Error('Identifiant YouTube invalide.'));
  return enqueue(id, true);
}

export async function relatedVideos(ids: string[]): Promise<VideoMetadata[]> {
  const results = await Promise.allSettled(ids.map(id => enqueue(id, false)));
  return results.flatMap(result =>
    result.status === 'fulfilled' && result.value ? [result.value] : []
  );
}
