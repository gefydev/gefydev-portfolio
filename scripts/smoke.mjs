// Prueba de humo del sitio YA compilado: levanta `astro preview` y exige 200 y las secciones en /es y /en,
// la redirección de "/" y que canonical, x-default y sitemap señalen a /es y /en (nunca a "/").
// Uso: node scripts/smoke.mjs (después de bun run build).
import { spawnSync } from 'node:child_process';
import http from 'node:http';

const port = process.env.SMOKE_PORT || '4499';
const astro = (...args) => spawnSync('npx', ['astro', 'preview', ...args], { stdio: 'ignore' });
astro('stop');
spawnSync('sh', ['-c', `npx astro preview --host 127.0.0.1 --port ${port} >/dev/null 2>&1 &`]);
// node:http y no fetch: fetch agrega su propio Accept-Language ("*") y acá se prueba el pedido sin ese header.
const get = (path, headers = {}) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, headers }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on('error', reject);
  });
let failed = '';
try {
  for (const path of ['/es', '/en']) {
    let res;
    for (let i = 0; i < 40 && !res; i++) res = await fetch(`http://127.0.0.1:${port}${path}`).catch(() => new Promise((r) => setTimeout(r, 250)));
    const html = res ? await res.text() : '';
    for (const id of ['hero', 'activity', 'projects', 'contact']) if (res?.status !== 200 || !html.includes(`id="${id}"`)) failed ||= `${path}: HTTP ${res?.status ?? 'sin respuesta'}, falta ${id}`;
    for (const tag of [`rel="canonical" href="https://gefy.dev${path}"`, 'hreflang="x-default" href="https://gefy.dev/es"']) if (!html.includes(tag)) failed ||= `${path}: falta ${tag}`;
  }
  // "/": 301 a /es sin Accept-Language (como Googlebot); 302 a /en si se prefiere inglés. Nunca cacheable.
  for (const [headers, status, location] of [[{}, 301, '/es'], [{ 'accept-language': 'es-AR,es;q=0.9' }, 301, '/es'], [{ 'accept-language': 'en-US,en;q=0.9' }, 302, '/en'], [{ cookie: 'user_lang=en' }, 302, '/en']]) {
    const res = await get('/', headers);
    const got = `${res.status} ${res.headers.location} ${res.headers['cache-control']}`;
    if (got !== `${status} ${location} private, no-store`) failed ||= `/ ${JSON.stringify(headers)}: ${got}`;
  }
  const sitemap = (await get('/sitemap.xml')).body;
  const locs = [...sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]).join(' ');
  const xDefault = [...sitemap.matchAll(/hreflang="x-default" href="([^"]*)"/g)].map((m) => m[1]).join(' ');
  if (locs !== 'https://gefy.dev/es https://gefy.dev/en') failed ||= `sitemap: <loc> ${locs}`;
  if (xDefault !== 'https://gefy.dev/es https://gefy.dev/es') failed ||= `sitemap: x-default ${xDefault}`;
} finally {
  astro('stop');
}
if (failed) {
  console.error(`[smoke] ${failed}`);
  process.exit(1);
}
console.log('[smoke] /es y /en responden 200 con sus secciones; "/", canonical, x-default y sitemap señalan a /es');
