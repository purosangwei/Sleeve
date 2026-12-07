// Builds dist/index.html: the app bundled and inlined, locked down by a Content-Security-Policy that allows only
// this exact script (by hash), the Google font, and the two public RPCs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { NETS } from './src/config.js';
const js = execFileSync('node_modules/@esbuild/linux-x64/bin/esbuild', ['src/app.js', '--bundle', '--minify', '--format=esm', '--target=es2020', '--legal-comments=none'], { maxBuffer: 1 << 26 }).toString()
  .replace(/<\/script/gi, '<\\/script').trim();
const hash = createHash('sha256').update(js).digest('base64');
const rpcs = [...new Set(Object.values(NETS).flatMap((n) => [n.rpc, n.logsRpc].filter(Boolean).map((u) => new URL(u).origin)))].join(' ');
const csp = [`default-src 'none'`, `script-src 'sha256-${hash}'`, `style-src 'unsafe-inline' https://fonts.googleapis.com`, `font-src https://fonts.gstatic.com`,
  `connect-src 'self' ${rpcs}`, `img-src 'self' data: blob:`, `frame-src https://dexscreener.com`, `base-uri 'none'`, `form-action 'none'`].join('; ');
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/index.html', fs.readFileSync('src/index.html', 'utf8').replace('__CSP__', csp).replace('__APP__', () => js));
fs.copyFileSync('../web/key.html', 'dist/key.html');
console.log('dist/index.html', (fs.statSync('dist/index.html').size / 1024).toFixed(0) + ' KB');
