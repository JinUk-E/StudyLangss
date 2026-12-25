import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const SAFE = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const TYPES = { '.wasm': 'application/wasm', '.js': 'text/javascript', '.data': 'application/octet-stream', '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const PERMISSIONS = 'fullscreen=(self), autoplay=(self), camera=(), microphone=(), geolocation=(), payment=()';

/** Serves static web builds from baseDir/<slug>/. The caller checks the owner; every failure returns false so it can send the usual 404. */
export function createPrivatePlay(baseDir) {
  return async (req, res, slug, subPath) => {
    const name = subPath || 'index.html';
    if (!SAFE.test(name)) return false;
    let handle, info;
    try {
      const root = await realpath(baseDir), base = await realpath(resolve(baseDir, slug));
      if (base !== root + sep + slug) return false;   // only a real folder with exactly this name: no links, no other-case folders
      const file = await realpath(resolve(base, name));
      if (!file.startsWith(base + sep)) return false;
      handle = await open(file); info = await handle.stat();   // size and bytes come from the same open file
      if (!info.isFile()) throw new Error('not a file');
      return await send(req, res, handle, info, file);
    } catch { return false; }
    finally { await handle?.close().catch(() => {}); }
  };
}

/** Lists slug folders under baseDir that hold an index.html, using the same realpath containment as the route. */
export function createPrivatePlayList(baseDir) {
  return async () => {
    try {
      const root = await realpath(baseDir), games = [];
      for (const name of await readdir(baseDir)) {
        if (!/^[a-z0-9-]+$/.test(name)) continue;
        const base = await realpath(resolve(baseDir, name)).catch(() => null);
        if (base === root + sep + name && (await stat(resolve(base, 'index.html')).catch(() => null))?.isFile()) games.push(name);
      }
      return games.sort();
    } catch { return []; }
  };
}

/** Reads baseDir/shared.txt on every call: one folder name per line, blank lines and # comments ignored. Missing or unreadable means nothing is shared. */
export function createSharedList(baseDir) {
  return async () => new Set((await readFile(resolve(baseDir, 'shared.txt'), 'utf8').catch(() => '')).split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')));
}

/** Reads baseDir/names.txt on every call: `<folder> <game name>` per line (first space splits), blank lines, # comments and nameless lines ignored. Missing or unreadable means no names. */
export function createNameList(baseDir) {
  return async () => new Map((await readFile(resolve(baseDir, 'names.txt'), 'utf8').catch(() => '')).split(/[\r\n\u2028\u2029]/).map(line => line.trim().match(/^([a-z0-9-]+)\s+(.+)$/)?.slice(1)).filter(Boolean));   // every line break splits, so one game's name can never swallow the next line
}

async function send(req, res, handle, info, file) {
  const gzip = file.endsWith('.unityweb');   // Unity builds are assumed to use Gzip compression (the .unityweb files are gzip bytes)
  const etag = `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  res.setHeader('Content-Type', TYPES[extname(gzip ? file.slice(0, -9) : file)] || 'application/octet-stream');
  if (gzip) res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Cache-Control', 'private, no-cache'); res.setHeader('ETag', etag);
  res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.setHeader('Content-Security-Policy', CSP); res.setHeader('Permissions-Policy', PERMISSIONS);
  if (req.headers['if-none-match'] === etag) { res.writeHead(304); res.end(); return true; }
  res.setHeader('Content-Length', info.size); res.writeHead(200);
  if (req.method === 'HEAD' || info.size === 0) { res.end(); return true; }
  try { await pipeline(handle.createReadStream({ end: info.size - 1 }), res); } catch { res.destroy(); }
  return true;
}
