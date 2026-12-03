export interface Track {
  mimeType: string;
  url?: string;
  signatureCipher?: string;
  cipher?: string;
  height?: number;
  bitrate?: number;
}

export interface PlayerData {
  streamingData?: { formats?: Track[]; adaptiveFormats?: Track[] };
  videoDetails?: { title?: string; author?: string; lengthSeconds?: string };
}

export function playerData(html: string): PlayerData | null {
  const match = /\bytInitialPlayerResponse\s*=\s*(\{)/.exec(html);
  if (!match) return null;
  const start = match.index + match[0].length - 1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) return JSON.parse(html.slice(start, index + 1));
  }
  return null;
}

export function watchUrl(id: string): URL {
  const url = new URL('https://m.youtube.com/watch');
  url.searchParams.set('v', id);
  return url;
}
