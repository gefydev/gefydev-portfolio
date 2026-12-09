import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { collect } from './github-data.mjs';

const config = { stars: ['a/one', 'a/two'], prs: ['a/one'], author: 'me' };
const previous = { fetchedAt: '2026-01-01T00:00:00.000Z', stars: { 'a/one': { value: 5, fetchedAt: '2026-01-01T00:00:00.000Z' }, 'a/two': { value: 7, fetchedAt: '2026-01-01T00:00:00.000Z' } }, prs: { 'a/one': { total: 3, merged: 2, fetchedAt: '2026-01-01T00:00:00.000Z' } } };
const now = () => new Date('2026-02-02T00:00:00.000Z');
const quiet = () => {};
const reply = (status, body, headers = {}) => ({ status, ok: status < 400, headers: new Headers(headers), json: async () => body });
const ok = async (url) => (url.includes('/search/') ? reply(200, { total_count: url.includes('merged') ? 8 : 9, incomplete_results: false }) : reply(200, { stargazers_count: url.endsWith('one') ? 100 : 200, private: false }));

test('trae stars y PRs, fecha cada valor y cuenta las llamadas', async () => {
  const r = await collect({ config, previous, fetchImpl: ok, now, log: quiet });
  assert.equal(r.data.stars['a/one'].value, 100);
  assert.deepEqual(r.data.prs['a/one'], { total: 9, merged: 8, fetchedAt: '2026-02-02T00:00:00.000Z' });
  assert.equal(r.data.fetchedAt, '2026-02-02T00:00:00.000Z');
  assert.deepEqual([r.calls, r.failures], [4, 0]);
});

test('sin red no rompe: conserva el snapshot, lo avisa y no adelanta la fecha', async () => {
  const logs = [];
  const r = await collect({ config, previous, fetchImpl: async () => { throw new Error('ENOTFOUND'); }, now, log: (m) => logs.push(m) });
  assert.deepEqual(r.data, previous);
  assert.equal(r.failures, 3);
  assert.match(logs.join('\n'), /se conserva el valor anterior/);
});

test('límite de GitHub o error parcial: actualiza lo que se pudo y mantiene el resto', async () => {
  const r = await collect({ config, previous, now, log: quiet, fetchImpl: async (url) => (url.includes('/search/') ? reply(403, {}, { 'x-ratelimit-remaining': '0' }) : url.endsWith('two') ? reply(500, {}) : ok(url)) });
  assert.equal(r.data.stars['a/one'].value, 100);
  assert.equal(r.data.stars['a/two'].value, 7);
  assert.deepEqual(r.data.prs, previous.prs);
  assert.equal(r.data.fetchedAt, previous.fetchedAt);
});

test('descarta respuestas raras: búsqueda incompleta, repo privado, número inválido, más fusionadas que totales', async () => {
  for (const fetchImpl of [
    async (url) => (url.includes('/search/') ? reply(200, { total_count: 9, incomplete_results: true }) : reply(200, { stargazers_count: 1, private: true })),
    async (url) => (url.includes('/search/') ? reply(200, { total_count: url.includes('merged') ? 10 : 9 }) : reply(200, { stargazers_count: 'x' }))
  ]) {
    const r = await collect({ config, previous, fetchImpl, now, log: quiet });
    assert.deepEqual(r.data, previous);
  }
});

test('token vencido: reintenta sin token y no lo imprime', async () => {
  const logs = [];
  const r = await collect({ config, previous, token: 'tok-secreto', now, log: (m) => logs.push(m), fetchImpl: async (url, o) => (o.headers.authorization ? reply(401, {}) : ok(url)) });
  assert.equal(r.failures, 0);
  assert.doesNotMatch(logs.join('\n'), /tok-secreto/);
});

test('el snapshot versionado cubre todos los repos configurados y todos los que usa el sitio', () => {
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const cfg = JSON.parse(read('../src/data/github-repos.json'));
  const snap = JSON.parse(read('../src/data/github-snapshot.json'));
  for (const repo of cfg.stars) assert.ok(Number.isInteger(snap.stars[repo]?.value), `faltan stars de ${repo}`);
  for (const repo of cfg.prs) assert.ok(Number.isInteger(snap.prs[repo]?.merged), `faltan PRs de ${repo}`);
  for (const repo of cfg.forgejo?.stars || []) assert.ok(Number.isInteger(snap.stars[repo]?.value), `faltan stars de ${repo} (Forgejo)`);
  for (const repo of cfg.forgejo?.prs || []) assert.ok(Number.isInteger(snap.prs[repo]?.merged), `faltan PRs de ${repo} (Forgejo)`);
  const known = (kind) => [...cfg[kind], ...(cfg.forgejo?.[kind] || [])];
  const projects = read('../src/data/projects.ts');
  for (const m of projects.matchAll(/starsOf\('([^']+)'\)/g)) assert.ok(known('stars').includes(m[1]), `${m[1]} no está en github-repos.json`);
  for (const m of projects.matchAll(/mergedPrsOf\('([^']+)'\)/g)) assert.ok(known('prs').includes(m[1]), `${m[1]} no está en github-repos.json`);
  assert.doesNotMatch(projects, /(stars|prsCount):\s*[1-9]/, 'quedó un número de GitHub escrito a mano');
});

test('Forgejo: stars y PRs del autor, mismas claves que GitHub', async () => {
  const cfg = { stars: [], prs: [], author: 'me', forgejo: { base: 'https://fj.example', stars: ['o/r'], prs: ['o/r'], author: 'me' } };
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/v1/repos/o/r')) return reply(200, { stars_count: 1234, private: false });
    if (url.includes('/api/v1/repos/search')) return repoList('o/r');
    if (url.includes('/issues?')) return reply(200, [
      { number: 7, title: 'uno', user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-12-01T10:00:00Z' } },
      { number: 8, title: 'dos', user: { login: 'me' }, pull_request: { merged: false, merged_at: null } }
    ], { 'x-total-count': '2' });
    throw new Error(`inesperada ${url}`);
  };
  const r = await collect({ config: cfg, previous: null, forgejoToken: 'tok', fetchImpl, now, log: quiet });
  assert.equal(r.data.stars['o/r'].value, 1234);
  assert.deepEqual({ total: r.data.prs['o/r'].total, merged: r.data.prs['o/r'].merged }, { total: 2, merged: 1 });
  assert.deepEqual(r.data.activity.items, [{ repo: 'o/r', number: 7, title: 'uno', mergedAt: '2026-12-01T10:00:00Z', url: 'https://fj.example/o/r/pulls/7', source: 'forgejo' }]);
  assert.equal(r.data.activity.total, 1);
  assert.equal(r.failures, 0);
});

test('Forgejo con `api`: las llamadas van al caché con el token y los links siguen en la instancia', async () => {
  const cfg = { stars: [], prs: [], author: 'me', forgejo: { base: 'https://fj.example', api: 'https://cache.example/', stars: ['o/r'], prs: ['o/r'], author: 'me' } };
  const urls = [];
  const tokens = [];
  const fetchImpl = async (url, opts) => {
    urls.push(url);
    tokens.push(opts?.headers?.authorization);
    if (url.endsWith('/api/v1/repos/o/r')) return reply(200, { stars_count: 5, private: false });
    if (url.includes('/api/v1/repos/search')) return repoList('o/r');
    if (url.includes('/issues?')) return reply(200, [{ number: 7, title: 'uno', user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-12-01T10:00:00Z' } }], { 'x-total-count': '1' });
    throw new Error(`inesperada ${url}`);
  };
  const r = await collect({ config: cfg, previous: null, forgejoToken: 'tok', fetchImpl, now, log: quiet });
  assert.ok(urls.length > 0 && urls.every((u) => u.startsWith('https://cache.example/api/v1/')), urls.join('\n'));
  assert.ok(tokens.every((t) => t === 'token tok'));
  assert.equal(r.data.activity.items[0].url, 'https://fj.example/o/r/pulls/7');
  assert.equal(r.data.stars['o/r'].source, 'https://fj.example');
});

test('Forgejo sin token o con PRs de otra persona: conserva el valor anterior', async () => {
  const cfg = { stars: [], prs: [], author: 'me', forgejo: { base: 'https://fj.example', stars: ['o/r'], prs: ['o/r'], author: 'me' } };
  const prev = { fetchedAt: '2026-01-01T00:00:00.000Z', stars: { 'o/r': { value: 9, fetchedAt: '2026-01-01T00:00:00.000Z' } }, prs: { 'o/r': { total: 4, merged: 3, fetchedAt: '2026-01-01T00:00:00.000Z' } } };
  const withoutToken = await collect({ config: cfg, previous: prev, fetchImpl: async () => { throw new Error('no debería llamar'); }, now, log: quiet });
  assert.deepEqual(withoutToken.data.stars, prev.stars);
  assert.deepEqual(withoutToken.data.prs, prev.prs);
  assert.equal(withoutToken.failures, 0); // sin token queda omitido, no es un fallo
  const other = async (url) => (url.endsWith('/api/v1/repos/o/r') ? reply(200, { stars_count: 10, private: false }) : reply(200, [{ user: { login: 'otro' }, pull_request: { merged: true } }], { 'x-total-count': '1' }));
  const r = await collect({ config: cfg, previous: prev, forgejoToken: 'tok', fetchImpl: other, now, log: quiet });
  assert.equal(r.data.stars['o/r'].value, 10);
  assert.deepEqual(r.data.prs, prev.prs);
});

test('actividad: conserva los PRs historicos de Forgejo y suma los nuevos sin repetir', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const prev = {
    fetchedAt: '2026-11-27T00:00:00.000Z',
    stars: {},
    prs: {},
    activity: { total: 1, items: [{ repo: 'o/r', number: 3, title: 'viejo', mergedAt: '2026-11-20T00:00:00Z', url: 'https://fj.example/o/r/pulls/3' }], fetchedAt: '2026-11-27T00:00:00.000Z' }
  };
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/v1/repos/o/r')) return reply(200, { stars_count: 1, private: false });
    if (url.includes('/issues?')) return reply(200, [
      { number: 3, title: 'viejo', user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-11-20T00:00:00Z' } },
      { number: 9, title: 'nuevo', user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-12-02T00:00:00Z' } }
    ], { 'x-total-count': '2' });
    throw new Error(`inesperada ${url}`);
  };
  const r = await collect({ config: cfg, previous: prev, forgejoToken: 'tok', fetchImpl, now, log: quiet });
  assert.deepEqual(r.data.activity.items.map((i) => i.number), [3, 9]);
  assert.equal(r.data.activity.total, 2);
  assert.equal(r.data.activity.fetchedAt, '2026-11-27T00:00:00.000Z'); // no promete datos mas nuevos que GitHub
});

// --- XCL: GitHub + Forgejo, se suman ---
const xcl = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: ['xcl/xcl'], prs: ['xcl/xcl'], author: 'me', github: { 'xcl/xcl': 'xcl-dev/xcl' } } };
const T0 = '2026-11-27T00:00:00.000Z';
const antes = {
  fetchedAt: T0,
  stars: { 'xcl/xcl': { value: 8625, fetchedAt: T0, parts: { github: { value: 8625, fetchedAt: T0 }, forgejo: { value: 3, fetchedAt: T0 } } } },
  prs: { 'xcl/xcl': { total: 43, merged: 35, fetchedAt: T0, parts: { github: { total: 43, merged: 35, fetchedAt: T0 }, forgejo: { total: 2, merged: 1, fetchedAt: T0 } } } }
};
// lista de repos de Forgejo (/repos/search): { data: [...] }
const repoList = (...repos) => reply(200, { ok: true, data: repos.map((r) => (typeof r === 'string' ? { full_name: r, private: false, archived: false } : r)) });
const forgejoOk = (stars, prs) => async (url) => {
  if (url.includes('/api/v1/repos/search')) return repoList('xcl/xcl');
  if (url.startsWith('https://fj.example/api/v1/repos/xcl/xcl') && !url.includes('/issues')) return reply(200, { stars_count: stars, private: false });
  if (url.includes('/issues?')) return reply(200, prs, { 'x-total-count': String(prs.length) });
  return null;
};
const pr = (number, title, at, merged = true) => ({ number, title, user: { login: 'me' }, pull_request: { merged, merged_at: merged ? at : null } });
const githubVivo = (stars, total, merged) => async (url) => {
  if (url.endsWith('/repos/xcl-dev/xcl')) return reply(200, { stargazers_count: stars, private: false, archived: false });
  if (url.includes('/search/')) return reply(200, { total_count: url.includes('merged') ? merged : total, incomplete_results: false });
  return null;
};
const juntos = (...fns) => async (url, o) => { for (const f of fns) { const r = await f(url, o); if (r) return r; } throw new Error(`inesperada ${url}`); };

test('XCL suma GitHub + Forgejo: estrellas, PRs totales y fusionados', async () => {
  const r = await collect({ config: xcl, previous: antes, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(githubVivo(9000, 50, 40), forgejoOk(7, [pr(1, 'a', '2026-12-01T00:00:00Z'), pr(2, 'b', '2026-12-02T00:00:00Z', false)])) });
  assert.equal(r.data.stars['xcl/xcl'].value, 9007);
  assert.deepEqual([r.data.prs['xcl/xcl'].total, r.data.prs['xcl/xcl'].merged], [52, 41]);
  assert.deepEqual(r.data.stars['xcl/xcl'].parts.github.value, 9000);
  assert.equal(r.data.stars['xcl/xcl'].parts.forgejo.value, 7);
  assert.equal(r.failures, 0);
  assert.equal(r.data.fetchedAt, '2026-02-02T00:00:00.000Z');
});

test('XCL: GitHub bloqueado (451), archivado o que responde 0 conserva el último valor bueno; nunca pisa con 0', async () => {
  const fj = forgejoOk(7, [pr(1, 'a', '2026-12-01T00:00:00Z')]);
  const casos = {
    451: async (url) => (url.includes('/repos/xcl-dev/xcl') || url.includes('/search/') ? reply(451, {}) : null),
    archivado: async (url) => (url.endsWith('/repos/xcl-dev/xcl') ? reply(200, { stargazers_count: 1, private: false, archived: true }) : null),
    cero: githubVivo(0, 0, 0),
    'búsqueda rota': async (url) => (url.endsWith('/repos/xcl-dev/xcl') ? reply(200, { stargazers_count: 9100, private: false, archived: false }) : url.includes('/search/') ? reply(200, { total_count: 5, incomplete_results: true }) : null)
  };
  for (const [nombre, gh] of Object.entries(casos)) {
    const r = await collect({ config: xcl, previous: antes, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(gh, fj) });
    const esperadoStars = nombre === 'búsqueda rota' ? 9100 + 7 : 8625 + 7;
    assert.equal(r.data.stars['xcl/xcl'].value, esperadoStars, nombre);
    assert.deepEqual([r.data.prs['xcl/xcl'].total, r.data.prs['xcl/xcl'].merged], [43 + 1, 35 + 1], nombre);
    assert.equal(r.failures, 0, nombre);
  }
});

test('XCL: el 451 de GitHub (xcl-dev/xcl) figura como «omitido», no como fallo, y la fecha general avanza', async () => {
  const logs = [];
  const gh = async (url) => (url.includes('/repos/xcl-dev/xcl') || url.includes('/search/') ? reply(451, {}) : null);
  const r = await collect({ config: xcl, previous: antes, forgejoToken: 'tok', now, log: (m) => logs.push(m), fetchImpl: juntos(gh, forgejoOk(0, [])) });
  assert.equal(r.failures, 0);
  assert.equal(r.skipped, 1);
  assert.ok(logs.some((l) => /xcl-dev\/xcl \(GitHub\): omitido \(HTTP 451/.test(l)));
  assert.ok(!logs.some((l) => /no está disponible/.test(l)));
  assert.notEqual(r.data.fetchedAt, T0);
  assert.equal(r.data.stars['xcl/xcl'].parts.github.value, 8625); // se conserva lo último bueno
});

test('XCL: Forgejo con desafío de Cloudflare o sin token queda omitido: se suma lo último bueno y la fecha general avanza', async () => {
  const challenge = async (url) => (url.startsWith('https://fj.example') ? reply(403, {}, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }) : null);
  const gh = async (url) => (url.includes('/xcl-dev/xcl') || url.includes('/search/') ? reply(451, {}) : null);
  const logs = [];
  const r = await collect({ config: xcl, previous: antes, forgejoToken: 'tok', now, log: (m) => logs.push(m), fetchImpl: juntos(challenge, gh) });
  assert.equal(r.data.stars['xcl/xcl'].value, 8625 + 3);
  assert.deepEqual([r.data.prs['xcl/xcl'].total, r.data.prs['xcl/xcl'].merged], [45, 36]);
  assert.equal(r.failures, 0);
  assert.equal(r.data.fetchedAt, '2026-02-02T00:00:00.000Z');
  assert.match(logs.join('\n'), /omitido \(desafío de Cloudflare/);
  const sinToken = await collect({ config: xcl, previous: antes, now, log: quiet, fetchImpl: gh });
  assert.equal(sinToken.data.stars['xcl/xcl'].value, 8625 + 3);
  assert.equal(sinToken.failures, 0);
});

test('XCL: un snapshot de antes de sumar (sin partes) toma lo publicado como la parte de GitHub', async () => {
  const viejo = { fetchedAt: T0, stars: { 'xcl/xcl': { value: 8625, fetchedAt: T0 } }, prs: { 'xcl/xcl': { total: 43, merged: 35, fetchedAt: T0 } } };
  const r = await collect({ config: xcl, previous: viejo, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(async (url) => (url.includes('xcl-dev') || url.includes('/search/') ? reply(451, {}) : null), forgejoOk(0, [])) });
  assert.equal(r.data.stars['xcl/xcl'].value, 8625);
  assert.deepEqual([r.data.prs['xcl/xcl'].total, r.data.prs['xcl/xcl'].merged], [43, 35]);
  assert.deepEqual(r.data.stars['xcl/xcl'].parts.github, { value: 8625, fetchedAt: T0 });
});

test('XCL actividad: combina los PRs de las dos fuentes sin repetir el que está en las dos', async () => {
  const cfg = { ...xcl, activity: true };
  const previo = { ...antes, activity: { total: 1, items: [{ repo: 'xcl/xcl', number: 3, title: 'Viejo', mergedAt: '2026-11-20T00:00:00Z', url: 'https://fj.example/xcl/xcl/pulls/3' }], fetchedAt: T0 } };
  const gh = async (url) => {
    if (url.endsWith('/repos/xcl-dev/xcl')) return reply(200, { stargazers_count: 8700, private: false, archived: false });
    if (url.includes('/search/issues?per_page=100')) return reply(200, { total_count: 2, incomplete_results: false, items: [
      { number: 3, title: 'viejo', repository_url: 'https://api.github.com/repos/xcl-dev/xcl', pull_request: { merged_at: '2026-11-20T00:00:00Z' } },
      { number: 5, title: 'solo en GitHub', repository_url: 'https://api.github.com/repos/xcl-dev/xcl', pull_request: { merged_at: '2026-11-22T00:00:00Z' } }
    ] });
    if (url.includes('/search/')) return reply(200, { total_count: url.includes('merged') ? 36 : 44, incomplete_results: false });
    return null;
  };
  const r = await collect({ config: cfg, previous: previo, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(gh, forgejoOk(2, [pr(3, 'Viejo', '2026-11-20T00:00:00Z'), pr(9, 'Solo en Forgejo', '2026-12-02T00:00:00Z')])) });
  assert.deepEqual(r.data.activity.items.map((i) => `${i.repo}#${i.number}`), ['xcl/xcl#3', 'xcl/xcl#5', 'xcl/xcl#9']);
  assert.equal(r.data.activity.total, 3);
  assert.equal(r.data.stars['xcl/xcl'].value, 8702);
});

test('el snapshot versionado trae las partes de XCL y la suma coincide', () => {
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const snap = JSON.parse(read('../src/data/github-snapshot.json'));
  const s = snap.stars['xcl/xcl'];
  const p = snap.prs['xcl/xcl'];
  assert.equal(s.value, s.parts.github.value + s.parts.forgejo.value);
  assert.equal(p.total, p.parts.github.total + p.parts.forgejo.total);
  assert.equal(p.merged, p.parts.github.merged + p.parts.forgejo.merged);
  assert.ok(s.value >= 8625 && p.merged >= 35, 'XCL no puede bajar de los últimos valores buenos de GitHub');
});

test('Actividad: PRs de Forgejo de todos los repos, mezclados con GitHub, por fecha y sin repetir', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: true, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const mio = (n, t, at) => ({ number: n, title: t, user: { login: 'me' }, pull_request: { merged: true, merged_at: at } });
  const fj = async (url) => {
    if (url.includes('/api/v1/repos/search')) return repoList('amigo/app', 'o/r');
    if (/\/api\/v1\/repos\/[^/]+\/[^/?]+$/.test(url)) return reply(200, { private: false, stars_count: 0 });
    if (url.includes('/repos/amigo/app/issues?')) return reply(200, [mio(4, 'otro repo', '2026-12-03T00:00:00Z')], { 'x-total-count': '1' });
    if (url.includes('/repos/o/r/issues?')) return reply(200, [mio(1, 'en o/r', '2026-12-01T00:00:00Z')], { 'x-total-count': '1' });
    return null;
  };
  const gh = async (url) => (url.includes('/search/issues?per_page=100') ? reply(200, { total_count: 1, incomplete_results: false, items: [
    { number: 12, title: 'en github', repository_url: 'https://api.github.com/repos/otra/lib', pull_request: { merged_at: '2026-12-02T00:00:00Z' } }
  ] }) : null);
  const r = await collect({ config: cfg, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj, gh) });
  assert.deepEqual(r.data.activity.items.map((i) => `${i.repo}#${i.number}`), ['o/r#1', 'otra/lib#12', 'amigo/app#4']);
  assert.equal(r.data.activity.total, 3);
  assert.ok(r.data.activity.items[2].url.startsWith('https://fj.example/amigo/app/pulls/4'));
  assert.ok(r.data.activity.items[1].url === undefined || r.data.activity.items[1].url.includes('github.com'));
  assert.equal(r.failures, 0);
});

test('Actividad: si la búsqueda global de Forgejo falla, no baja la lista (queda lo anterior)', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const previo = { fetchedAt: T0, stars: {}, prs: {}, activity: { total: 2, fetchedAt: T0, items: [
    { repo: 'amigo/app', number: 4, title: 'x', mergedAt: '2026-12-03T00:00:00Z', url: 'https://fj.example/amigo/app/pulls/4' },
    { repo: 'o/r', number: 1, title: 'y', mergedAt: '2026-12-01T00:00:00Z', url: 'https://fj.example/o/r/pulls/1' }
  ] } };
  const fj = async (url) => (url.includes('/api/v1/repos/search') ? reply(500, {}) : url.includes('/issues?') ? reply(200, [], { 'x-total-count': '0' }) : null);
  const r = await collect({ config: cfg, previous: previo, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.deepEqual(r.data.activity.items.map((i) => `${i.repo}#${i.number}`), ['o/r#1', 'amigo/app#4']);
  assert.equal(r.data.fetchedAt, T0); // un fallo real no adelanta la fecha general
});

test('Actividad: un repo privado (o que no se puede confirmar público) de Forgejo no se consulta ni llega al snapshot', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const mio = (n, t) => ({ number: n, title: t, user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-12-03T00:00:00Z' } });
  const pedidos = [];
  const fj = async (url) => {
    pedidos.push(url);
    if (url.includes('/api/v1/repos/search')) return repoList({ full_name: 'acme/interno', private: true }, { full_name: 'acme/dudoso' }, 'acme/abierto');
    if (url.includes('/repos/acme/abierto/issues?')) return reply(200, [mio(3, 'público')], { 'x-total-count': '1' });
    if (url.includes('/repos/acme/') && url.includes('/issues?')) return reply(200, [mio(1, 'Parche del cliente ACME (confidencial)')], { 'x-total-count': '1' });
    if (url.includes('/issues?')) return reply(200, [], { 'x-total-count': '0' });
    return null;
  };
  const r = await collect({ config: cfg, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.deepEqual(r.data.activity.items.map((i) => i.repo), ['acme/abierto']);
  assert.ok(!JSON.stringify(r.data).includes('ACME'));
  assert.ok(!pedidos.some((u) => u.includes('acme/interno') || u.includes('acme/dudoso')), 'no se consultan los repos no públicos');
});

test('Actividad: Forgejo se consulta repo por repo con created_by (la búsqueda global no filtra por autor) y solo entran los PRs del autor', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const todos = [
    { number: 1, title: 'mío', user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-12-01T00:00:00Z' } },
    { number: 2, title: 'de otra persona', user: { login: 'otro' }, pull_request: { merged: true, merged_at: '2026-12-02T00:00:00Z' } }
  ];
  const pedidos = [];
  // un server que respeta created_by, como /repos/{repo}/issues
  const fj = async (url) => {
    pedidos.push(url);
    if (url.includes('/api/v1/repos/search')) return repoList('o/r', 'amigo/app');
    if (/\/api\/v1\/repos\/[^/]+\/[^/?]+$/.test(url)) return reply(200, { private: false, stars_count: 0 });
    if (url.includes('/issues?')) {
      const autor = new URL(url).searchParams.get('created_by');
      const lista = url.includes('/repos/o/r/') ? todos.filter((i) => i.user.login === autor) : [];
      return reply(200, lista, { 'x-total-count': String(lista.length) });
    }
    return null;
  };
  const r = await collect({ config: cfg, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.deepEqual(r.data.activity.items.map((i) => `${i.repo}#${i.number}`), ['o/r#1']);
  assert.equal(r.failures, 0);
  assert.ok(!pedidos.some((u) => u.includes('/repos/issues/search')), 'no usa la búsqueda global');
  assert.ok(pedidos.filter((u) => u.includes('/issues?')).every((u) => new URL(u).searchParams.get('created_by') === 'me'));
  assert.ok(pedidos.some((u) => u.includes('/repos/amigo/app/issues?')), 'recorre todos los repos públicos');
});

test('Actividad: si un repo de Forgejo devuelve PRs de otra persona (filtro ignorado), es fallo y se conserva lo anterior', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const ajeno = { number: 9, title: 'ajeno', user: { login: 'otro' }, pull_request: { merged: true, merged_at: '2026-12-01T00:00:00Z' } };
  const previo = { fetchedAt: T0, stars: {}, prs: {}, activity: { total: 1, fetchedAt: T0, items: [{ repo: 'o/r', number: 1, title: 'y', mergedAt: '2026-12-01T00:00:00Z', url: 'https://fj.example/o/r/pulls/1' }] } };
  const fj = async (url) => (url.includes('/api/v1/repos/search') ? repoList('o/r', 'x/y') : url.endsWith('/api/v1/repos/o/r') ? reply(200, { private: false }) : url.includes('/repos/x/y/issues?') ? reply(200, [ajeno], { 'x-total-count': '1' }) : url.includes('/issues?') ? reply(200, [], { 'x-total-count': '0' }) : null);
  const r = await collect({ config: cfg, previous: previo, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.ok(!r.data.activity.items.some((i) => i.number === 9));
  assert.equal(r.failures, 1);
  assert.equal(r.data.fetchedAt, T0);
});

test('Actividad: título o repo bloqueado de Forgejo pasa por la misma lista de bloqueo que GitHub', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, exclude: ['o/r#5'], forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const mio = (n) => ({ number: n, title: `Area: t${n}`, user: { login: 'me' }, pull_request: { merged: true, merged_at: `2026-12-0${n}T00:00:00Z` } });
  const fj = async (url) => (url.includes('/api/v1/repos/search') ? repoList('o/r') : url.endsWith('/api/v1/repos/o/r') ? reply(200, { private: false }) : url.includes('/issues?') ? reply(200, [mio(5), mio(6)], { 'x-total-count': '2' }) : null);
  const r = await collect({ config: cfg, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.deepEqual(r.data.activity.items.map((i) => i.number), [6]);
});

test('XCL: un 0 de Forgejo sobre un valor bueno de Forgejo se conserva (igual que en GitHub)', async () => {
  const prev = { fetchedAt: T0, stars: { 'xcl/xcl': { value: 8632, fetchedAt: T0, parts: { github: { value: 8625, fetchedAt: T0 }, forgejo: { value: 7, fetchedAt: T0 } } } },
    prs: { 'xcl/xcl': { total: 45, merged: 36, fetchedAt: T0, parts: { github: { total: 43, merged: 35, fetchedAt: T0 }, forgejo: { total: 2, merged: 1, fetchedAt: T0 } } } } };
  const gh = async (url) => (url.includes('/xcl-dev/xcl') || url.includes('/search/') ? reply(451, {}) : null);
  const r = await collect({ config: xcl, previous: prev, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(forgejoOk(0, []), gh) });
  assert.equal(r.data.stars['xcl/xcl'].value, 8632);
  assert.deepEqual([r.data.prs['xcl/xcl'].total, r.data.prs['xcl/xcl'].merged], [45, 36]);
});

test('XCL: sin snapshot previo y con GitHub caído no se inventa un 0/0: la fecha general no avanza', async () => {
  const gh = async (url) => (url.includes('/xcl-dev/xcl') || url.includes('/search/') ? reply(451, {}) : null);
  const r = await collect({ config: xcl, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(forgejoOk(0, []), gh) });
  assert.ok(r.failures > 0);
  assert.equal(r.data.fetchedAt, null);
});

test('Actividad: origen según de dónde vino el dato; los históricos con link muerto de Forgejo son de GitHub y no lo conservan', async () => {
  const cfg = { ...xcl, activity: true };
  const previo = { ...antes, activity: { total: 2, fetchedAt: T0, items: [
    { repo: 'xcl/xcl', number: 47, title: 'Viejo uno', mergedAt: '2026-11-22T00:00:00Z', url: 'https://fj.example/xcl/xcl/pulls/47' },
    { repo: 'xcl/xcl', number: 48, title: 'Viejo dos', mergedAt: '2026-11-23T00:00:00Z', source: 'github', url: 'https://web.archive.org/web/2026/https://github.com/xcl-dev/xcl/pull/48' }
  ] } };
  const gh = async (url) => (url.includes('/xcl-dev/xcl') || url.includes('/search/') ? reply(451, {}) : null);
  const r = await collect({ config: cfg, previous: previo, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(forgejoOk(0, [pr(47, 'Nuevo en Forgejo', '2026-12-02T00:00:00Z')]), gh) });
  const por = Object.fromEntries(r.data.activity.items.map((i) => [`${i.source}:${i.number}`, i]));
  // el #47 nuevo de Forgejo NO pisa al #47 histórico de GitHub (numeran distinto): son dos cuadros
  assert.deepEqual(Object.keys(por).sort(), ['forgejo:47', 'github:47', 'github:48']);
  assert.equal(por['github:47'].url, null);
  assert.match(por['github:48'].url, /web\.archive\.org/);
  assert.match(por['forgejo:47'].url, /^https:\/\/fj\.example\/xcl\/xcl\/pulls\/47$/);
  assert.equal(r.data.activity.total, 3);
});

// --- privacidad, paginación y 451 sin respaldo (revisión de Curie, PR #17) ---
const cfgPriv = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: ['sec/ret', 'o/r'], prs: ['sec/ret', 'o/r'], author: 'me' } };
const itemF = (repo, n, title) => ({ repo, number: n, title, mergedAt: '2026-11-20T00:00:00Z', url: `https://fj.example/${repo}/pulls/${n}`, source: 'forgejo' });

test('Privacidad: un repo configurado que Forgejo declara privado no se consulta ni se publica, y lo guardado se saca', async () => {
  const previo = {
    fetchedAt: T0,
    stars: { 'sec/ret': { value: 5, fetchedAt: T0 }, 'o/r': { value: 1, fetchedAt: T0 } },
    prs: { 'sec/ret': { total: 2, merged: 2, fetchedAt: T0 }, 'o/r': { total: 0, merged: 0, fetchedAt: T0 } },
    activity: { total: 2, fetchedAt: T0, items: [itemF('sec/ret', 1, 'Secreto'), itemF('o/r', 2, 'Público')] }
  };
  const pedidos = [];
  const logs = [];
  const fj = async (url) => {
    pedidos.push(url);
    if (url.includes('/api/v1/repos/search')) return repoList('o/r');
    if (url.endsWith('/api/v1/repos/sec/ret')) return reply(200, { private: true, stars_count: 5 });
    if (url.endsWith('/api/v1/repos/o/r')) return reply(200, { private: false, stars_count: 1 });
    if (url.includes('/repos/o/r/issues?')) return reply(200, [{ number: 2, title: 'Público', user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-11-20T00:00:00Z' } }], { 'x-total-count': '1' });
    if (url.includes('/issues?')) return reply(200, [{ number: 1, title: 'Secreto', user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-11-20T00:00:00Z' } }], { 'x-total-count': '1' });
    return null;
  };
  const r = await collect({ config: cfgPriv, previous: previo, forgejoToken: 'tok', now, log: (m) => logs.push(m), fetchImpl: juntos(fj) });
  assert.ok(!pedidos.some((u) => u.includes('/repos/sec/ret/issues')), 'no se piden los PRs de un repo privado');
  assert.equal(r.data.stars['sec/ret'], undefined);
  assert.equal(r.data.prs['sec/ret'], undefined);
  assert.ok(!JSON.stringify(r.data).includes('Secreto') && !JSON.stringify(r.data).includes('sec/ret'));
  assert.deepEqual(r.data.activity.items.map((i) => i.repo), ['o/r']);
  assert.equal(r.failures, 0);
});

test('Privacidad: un PR guardado de Forgejo de un repo que ya no está en la lista pública completa deja de publicarse', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const previo = { fetchedAt: T0, stars: {}, prs: {}, activity: { total: 2, fetchedAt: T0, items: [itemF('o/r', 2, 'Público'), itemF('x/viejo', 1, 'Ahora privado')] } };
  const fj = async (url) => (url.includes('/api/v1/repos/search') ? repoList('o/r') : url.endsWith('/api/v1/repos/o/r') ? reply(200, { private: false }) : url.includes('/issues?') ? reply(200, [], { 'x-total-count': '0' }) : null);
  const r = await collect({ config: cfg, previous: previo, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.deepEqual(r.data.activity.items.map((i) => i.repo), ['o/r']);
});

test('Privacidad: la lista de repos se pide solo con los públicos (private=false)', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const pedidos = [];
  const fj = async (url) => { pedidos.push(url); return url.includes('/api/v1/repos/search') ? repoList('o/r') : url.endsWith('/api/v1/repos/o/r') ? reply(200, { private: false }) : url.includes('/issues?') ? reply(200, [], { 'x-total-count': '0' }) : null; };
  await collect({ config: cfg, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.ok(pedidos.some((u) => u.includes('/repos/search') && new URL(u).searchParams.get('private') === 'false'));
});

test('Paginación: más de 500 repos es lectura incompleta (fallo), no «datos completos»', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const previo = { fetchedAt: T0, stars: {}, prs: {}, activity: { total: 1, fetchedAt: T0, items: [itemF('o/r', 2, 'Público')] } };
  const muchos = Array.from({ length: 50 }, (_, i) => ({ full_name: `a/r${i}`, private: false }));
  const fj = async (url) => (url.includes('/api/v1/repos/search') ? reply(200, { ok: true, data: muchos }) : url.endsWith('/api/v1/repos/o/r') ? reply(200, { private: false }) : url.includes('/issues?') ? reply(200, [], { 'x-total-count': '0' }) : null);
  const r = await collect({ config: cfg, previous: previo, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.equal(r.failures, 1);
  assert.equal(r.data.fetchedAt, T0);
  assert.deepEqual(r.data.activity.items.map((i) => i.repo), ['o/r']); // se conserva lo anterior
});

test('XCL: 451 de GitHub sin valor guardado es un fallo (no «omitido»), sin respaldo inventado y sin publicar una suma 0 + Forgejo', async () => {
  const logs = [];
  const gh = async (url) => (url.includes('/repos/xcl-dev/xcl') || url.includes('/search/') ? reply(451, {}) : null);
  const r = await collect({ config: xcl, previous: null, forgejoToken: 'tok', now, log: (m) => logs.push(m), fetchImpl: juntos(gh, forgejoOk(3, [])) });
  assert.equal(r.failures, 1);
  assert.equal(r.skipped, 0);
  assert.ok(!logs.some((l) => /se usa el último valor bueno/.test(l) && /xcl-dev\/xcl \(GitHub\)/.test(l)), 'no dice que usa un respaldo que no existe');
  assert.ok(logs.some((l) => /no hay valor guardado/.test(l)));
  assert.equal(r.data.stars['xcl/xcl'], undefined);
  assert.equal(r.data.prs['xcl/xcl'], undefined);
  assert.equal(r.data.fetchedAt, null);
});

test('Privacidad: si lo único guardado era de un repo que pasó a privado, la actividad queda vacía (no se conserva sin filtrar)', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['sec/ret'], author: 'me' } };
  const previo = { fetchedAt: T0, stars: {}, prs: {}, activity: { total: 1, fetchedAt: T0, items: [itemF('sec/ret', 1, 'Secreto')] } };
  const fj = async (url) => (url.includes('/api/v1/repos/search') ? repoList('o/r') : url.endsWith('/api/v1/repos/sec/ret') ? reply(200, { private: true }) : url.includes('/issues?') ? reply(200, [], { 'x-total-count': '0' }) : null);
  const r = await collect({ config: cfg, previous: previo, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.ok(!JSON.stringify(r.data).includes('Secreto'));
  assert.deepEqual(r.data.activity?.items ?? [], []);
});

test('Privacidad: si el detalle del repo dice privado y la lista todavía dice público, prevalece privado (no se piden sus PRs ni se publican)', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['sec/ret'], author: 'me' } };
  const pedidos = [];
  const fj = async (url) => {
    pedidos.push(url);
    if (url.includes('/api/v1/repos/search')) return repoList('sec/ret'); // lista desactualizada: lo marca público
    if (url.endsWith('/api/v1/repos/sec/ret')) return reply(200, { private: true });
    if (url.includes('/issues?')) return reply(200, [{ number: 1, title: 'Secreto', user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-12-01T00:00:00Z' } }], { 'x-total-count': '1' });
    return null;
  };
  const r = await collect({ config: cfg, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.ok(!pedidos.some((u) => u.includes('/repos/sec/ret/issues')));
  assert.ok(!JSON.stringify(r.data).includes('Secreto'));
});

test('XCL: 451 con estrellas de respaldo pero sin PRs y Forgejo privado: no se restauran las estrellas privadas ni se cuenta omitido', async () => {
  const logs = [];
  const previo = { fetchedAt: T0, stars: { 'xcl/xcl': { value: 8628, fetchedAt: T0, parts: { github: { value: 8625, fetchedAt: T0 }, forgejo: { value: 3, fetchedAt: T0 } } } }, prs: {} };
  const gh = async (url) => (url.includes('/repos/xcl-dev/xcl') || url.includes('/search/') ? reply(451, {}) : null);
  const fj = async (url) => (url.includes('/api/v1/repos/search') ? repoList() : url.endsWith('/api/v1/repos/xcl/xcl') ? reply(200, { private: true, stars_count: 3 }) : null);
  const r = await collect({ config: xcl, previous: previo, forgejoToken: 'tok', now, log: (m) => logs.push(m), fetchImpl: juntos(gh, fj) });
  assert.ok(!logs.some((l) => /xcl-dev\/xcl \(GitHub\): omitido/.test(l)), 'el 451 de GitHub no es omitido sin respaldo de las dos partes');
  assert.equal(r.failures, 1);
  assert.equal(r.data.stars['xcl/xcl'].value, 8625);
  assert.equal(r.data.stars['xcl/xcl'].parts.forgejo.value, 0);
});

test('Paginación: exactamente 500 repos con X-Total-Count 500 es lectura completa', async () => {
  const cfg = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };
  const pagina = Array.from({ length: 50 }, (_, i) => ({ full_name: `a/r${i}`, private: false }));
  const fj = async (url) => {
    if (url.includes('/api/v1/repos/search')) {
      const n = Number(new URL(url).searchParams.get('page'));
      return reply(200, { ok: true, data: pagina.map((r) => ({ ...r, full_name: `${r.full_name}p${n}` })) }, { 'x-total-count': '500' });
    }
    if (url.endsWith('/api/v1/repos/o/r')) return reply(200, { private: false });
    if (url.includes('/issues?')) return reply(200, [], { 'x-total-count': '0' });
    return null;
  };
  const r = await collect({ config: cfg, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(fj) });
  assert.equal(r.failures, 0);
});

test('XCL: `parts.github: null` explícito es «falta», no se toma el total previo (de Forgejo) como GitHub', async () => {
  const previo = {
    fetchedAt: T0,
    stars: { 'xcl/xcl': { value: 4, fetchedAt: T0, parts: { github: null, forgejo: { value: 4, fetchedAt: T0 } } } },
    prs: { 'xcl/xcl': { total: 2, merged: 2, fetchedAt: T0, parts: { github: null, forgejo: { total: 2, merged: 2, fetchedAt: T0 } } } }
  };
  const gh = async (url) => (url.includes('/repos/xcl-dev/xcl') || url.includes('/search/') ? reply(451, {}) : null);
  const fj = async (url) => (url.includes('/api/v1/repos/search') ? repoList() : url.endsWith('/api/v1/repos/xcl/xcl') ? reply(200, { private: true, stars_count: 4 }) : null);
  const r = await collect({ config: xcl, previous: previo, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(gh, fj) });
  assert.equal(r.failures, 1);
  assert.equal(r.data.stars['xcl/xcl'], undefined);
  assert.equal(r.data.prs['xcl/xcl'], undefined);
});

const prsPaginados = (paginas, header) => async (url) => {
  if (url.includes('/api/v1/repos/search')) return repoList();
  if (url.endsWith('/api/v1/repos/o/r')) return reply(200, { private: false, stars_count: 1 });
  if (url.includes('/repos/o/r/issues?')) {
    const n = Number(new URL(url).searchParams.get('page'));
    const lista = paginas[n - 1] || [];
    return reply(200, lista, header == null ? {} : { 'x-total-count': String(header) });
  }
  return null;
};
const nPrs = (desde, cuantos) => Array.from({ length: cuantos }, (_, i) => ({ number: desde + i, title: `p${desde + i}`, user: { login: 'me' }, pull_request: { merged: true, merged_at: '2026-12-01T00:00:00Z' } }));
const cfgPrs = { stars: [], prs: [], author: 'me', activity: false, forgejo: { base: 'https://fj.example', stars: [], prs: ['o/r'], author: 'me' } };

test('Paginación: sin X-Total-Count, 50 + 5 PRs se leen las dos páginas', async () => {
  const r = await collect({ config: cfgPrs, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(prsPaginados([nPrs(1, 50), nPrs(51, 5)], null)) });
  assert.equal(r.failures, 0);
  assert.deepEqual([r.data.prs['o/r'].total, r.data.prs['o/r'].merged], [55, 55]);
});

test('Paginación: una lista que termina antes del total informado es lectura incompleta (fallo), no un recorte silencioso', async () => {
  const r = await collect({ config: cfgPrs, previous: null, forgejoToken: 'tok', now, log: quiet, fetchImpl: juntos(prsPaginados([nPrs(1, 25)], 55)) });
  assert.equal(r.failures, 1);
  assert.equal(r.data.prs['o/r'], undefined);
});
