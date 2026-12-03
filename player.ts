import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const vendor = new URL('./vendor/ejs/', import.meta.url);
const [library, core] = await Promise.all(['lib.min.js', 'core.min.js'].map(file =>
  readFile(new URL(file, vendor), 'utf8')));
const solver = [library, 'var {meriyah,astring}=lib;', core].join('\n');

export const userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1';

export async function resolveMediaUrl(url: URL, cipher: URLSearchParams, html: string, signal: AbortSignal): Promise<URL> {
  const challenge = url.searchParams.get('n');
  const signature = cipher.get('s');
  if (!challenge && !signature) return url;
  const requests: { type: 'n' | 'sig'; challenges: [string] }[] = [];
  if (challenge) requests.push({ type: 'n', challenges: [challenge] });
  if (signature) requests.push({ type: 'sig', challenges: [signature] });
  const path = /\/s\/player\/[\w/.-]+\/base\.js/.exec(html)?.[0];
  if (!path) throw new Error('Le script du lecteur YouTube est introuvable.');
  const response = await fetch('https://www.youtube.com' + path, { redirect: 'error', signal });
  if (!response.ok) throw new Error('Le script du lecteur YouTube est inaccessible.');
  const player = await response.text();
  const input = JSON.stringify({ type: 'player', player, requests });
  const script = solver + '\njsc(' + input + ')';
  const program = 'const vm = require("node:vm");' +
    'const output = vm.runInNewContext(' + JSON.stringify(script) + ', Object.create(null), {timeout:3000});' +
    'process.stdout.write(JSON.stringify(output.responses?.map(item => item.data ?? {}) ?? []));';
  const data = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
    const child = spawn(process.execPath, ['--permission', '--input-type=commonjs', '-'], {
      env: {}, signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      stdio: ['pipe', 'pipe', 'ignore']
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 4096) child.kill();
    });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error('Le traitement du lecteur YouTube a échoué.'));
      try {
        const output: unknown = JSON.parse(stdout);
        if (!Array.isArray(output)) throw new Error('Réponse inattendue du lecteur YouTube.');
        resolve(output);
      } catch (issue) {
        reject(issue);
      }
    });
    child.stdin.end(program);
  });
  for (const [index, request] of requests.entries()) {
    const value = data[index]?.[request.challenges[0]];
    if (typeof value !== 'string' || !value) throw new Error('Le flux vidéo n’a pas pu être préparé.');
    const parameter = request.type === 'n' ? 'n' : (cipher.get('sp') || 'signature');
    url.searchParams.set(parameter, value);
  }
  return url;
}
