// Builds dist/index.html: the app bundled and inlined, locked down by a Content-Security-Policy that allows only
// this exact script (by hash) and same-origin files (the server serves only its own whitelisted files), the Google font, and the public RPCs.
// The WebGL landing (three.js) is a separate file, dist/hero3d.<hash>.js, loaded only on the home page.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { NETS } from './src/config.js';
const ESB = 'node_modules/@esbuild/linux-x64/bin/esbuild';
fs.mkdirSync('dist', { recursive: true });
const hero = execFileSync(ESB, ['src/hero3d.js', '--bundle', '--minify', '--format=esm', '--target=es2020', '--legal-comments=none'], { maxBuffer: 1 << 26 });
const heroName = `hero3d.${createHash('sha256').update(hero).digest('hex').slice(0, 12)}.js`;
for (const f of fs.readdirSync('dist')) if (/^hero3d\.[0-9a-f]+\.js$/.test(f) && f !== heroName) fs.unlinkSync('dist/' + f);
fs.writeFileSync('dist/' + heroName, hero);
const js = execFileSync(ESB, ['src/app.js', '--bundle', '--minify', '--format=esm', '--target=es2020', '--legal-comments=none', `--define:__HERO3D__="/${heroName}"`], { maxBuffer: 1 << 26 }).toString()
  .replace(/<\/script/gi, '<\\/script').trim();
const hash = createHash('sha256').update(js).digest('base64');
const rpcs = [...new Set(Object.values(NETS).flatMap((n) => [n.rpc, n.logsRpc].filter(Boolean).map((u) => new URL(u).origin)))].join(' ');
const csp = [`default-src 'none'`, `script-src 'sha256-${hash}' 'self'`, `style-src 'unsafe-inline' https://fonts.googleapis.com`, `font-src https://fonts.gstatic.com`,
  `connect-src 'self' ${rpcs}`, `img-src 'self' data: blob:`, `frame-src https://dexscreener.com`, `base-uri 'none'`, `form-action 'none'`].join('; ');
fs.writeFileSync('dist/index.html', fs.readFileSync('src/index.html', 'utf8').replace('__CSP__', csp).replace('__APP__', () => js));
fs.copyFileSync('../web/key.html', 'dist/key.html');
console.log('dist/index.html', (fs.statSync('dist/index.html').size / 1024).toFixed(0) + ' KB,', heroName, (hero.length / 1024).toFixed(0) + ' KB');
