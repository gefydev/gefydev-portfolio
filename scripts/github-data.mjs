// Datos de GitHub del portfolio (stars y PRs), calculados antes de compilar.
// Fuente única: src/data/github-repos.json (qué pedir) y src/data/github-snapshot.json (último valor bueno, versionado).
// Nunca rompe el build: lo que no se puede traer (sin red, límite, error) conserva el valor del snapshot y queda en el log.
//   node scripts/github-data.mjs           en Vercel o CI reescribe el snapshot del workspace (no se commitea)
//   node scripts/github-data.mjs --write   lo reescribe también en local
// GITHUB_TOKEN es opcional (solo lectura de repos públicos); sin token alcanzan 7 llamadas REST y 4 de búsqueda.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadList, sanitize } from './check-titles.mjs';

const API = 'https://api.github.com';
const isCount = (n) => Number.isInteger(n) && n >= 0;

// Forgejo (XCL se mudó de GitHub a git.xcl.st). La instancia pide sesión: hace falta un token de solo lectura.
// Mismo formato de snapshot que GitHub, así las páginas no cambian: stars[repo].value y prs[repo].total/merged.
export async function collectForgejo({ config, previous, token, fetchImpl = fetch, now = () => new Date(), log = console.log, timeoutMs = 8000 }) {
  const fj = config?.forgejo;
  const out = { stars: { ...previous?.stars }, prs: { ...previous?.prs }, activity: null };
  if (!fj?.base) return { data: out, calls: 0, failures: 0 };
  const base = String(fj.base).replace(/\/+$/, '');
  const author = String(fj.author || config.author || '').toLowerCase();
  const at = now().toISOString();
  let calls = 0;
  let failures = 0;

  async function get(path) {
    calls += 1;
    if (!token) throw new Error('sin FORGEJO_TOKEN');
    const res = await fetchImpl(`${base}${path}`, {
      headers: { accept: 'application/json', authorization: `token ${token}`, 'user-agent': 'portfolio-build' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }

  async function attempt(label, fn) {
    try {
      await fn();
    } catch (error) {
      failures += 1;
      log(`[github-data] ${label}: ${error.message}; se conserva el valor anterior`);
    }
  }

  for (const repo of fj.stars || []) {
    await attempt(`stars de ${repo} (Forgejo)`, async () => {
      const data = await (await get(`/api/v1/repos/${repo}`)).json();
      if (!isCount(data?.stars_count)) throw new Error('respuesta inesperada');
      out.stars[repo] = { value: data.stars_count, fetchedAt: at, source: base };
    });
  }

  for (const repo of fj.prs || []) {
    await attempt(`PRs en ${repo} (Forgejo)`, async () => {
      // created_by filtra en el server; se valida igual cada PR para no contar los de otra persona
      const q = `?state=all&type=pullrequests&created_by=${encodeURIComponent(fj.author || '')}&limit=50`;
      const items = [];
      let total = null;
      for (let page = 1; page <= 10; page++) {
        const res = await get(`/api/v1/repos/${repo}/issues${q}&page=${page}`);
        const list = await res.json();
        if (!Array.isArray(list)) throw new Error('respuesta inesperada');
        if (total === null) {
          const h = Number(res.headers.get('x-total-count'));
          total = Number.isInteger(h) && h >= 0 ? h : null;
        }
        items.push(...list);
        if (list.length < 50 || (total !== null && items.length >= total)) break;
      }
      for (const it of items) {
        if (!it?.pull_request || String(it.user?.login || '').toLowerCase() !== author) throw new Error('el filtro por autor no se respetó');
      }
      const count = total ?? items.length;
      const mergedItems = items.filter((it) => it.pull_request?.merged === true && it.pull_request?.merged_at);
      if (mergedItems.length > count) throw new Error('conteos incoherentes');
      out.prs[repo] = { total: count, merged: mergedItems.length, fetchedAt: at, source: base };
      // mismos PRs para "cada cuadro es un PR": el numero y el titulo son los de siempre, el link apunta a Forgejo
      out.activity = mergedItems.map((it) => ({
        repo,
        number: it.number,
        title: String(it.title || '').slice(0, 200),
        mergedAt: it.pull_request.merged_at,
        url: `${base}/${repo}/pulls/${it.number}`
      }));
    });
  }

  return { data: out, calls, failures };
}

export async function collect({ config, previous, token, forgejoToken, fetchImpl = fetch, now = () => new Date(), log = console.log, timeoutMs = 8000 }) {
  const out = { fetchedAt: previous?.fetchedAt ?? null, stars: { ...previous?.stars }, prs: { ...previous?.prs } };
  const at = now().toISOString();
  let calls = 0;
  let failures = 0;
  let auth = token || null;

  async function get(path) {
    calls += 1;
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'portfolio-build', 'x-github-api-version': '2022-11-28' };
    if (auth) headers.authorization = `Bearer ${auth}`;
    const res = await fetchImpl(`${API}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401 && auth) {
      log('[github-data] GITHUB_TOKEN rechazado (401): se sigue sin token');
      auth = null;
      return get(path);
    }
    if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
      throw new Error(`límite de GitHub (HTTP ${res.status})`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function attempt(label, fn) {
    try {
      await fn();
    } catch (error) {
      failures += 1;
      log(`[github-data] ${label}: ${error.message}; se conserva el valor anterior`);
    }
  }

  for (const repo of config.stars) {
    await attempt(`stars de ${repo}`, async () => {
      const data = await get(`/repos/${repo}`);
      if (data.private || !isCount(data.stargazers_count)) throw new Error('respuesta inesperada o repo privado');
      out.stars[repo] = { value: data.stargazers_count, fetchedAt: at };
    });
  }

  for (const repo of config.prs) {
    await attempt(`PRs en ${repo}`, async () => {
      const count = async (extra) => {
        const q = encodeURIComponent(`is:pr is:public author:${config.author} repo:${repo}${extra}`);
        const data = await get(`/search/issues?per_page=1&q=${q}`);
        if (data.incomplete_results || !isCount(data.total_count)) throw new Error('búsqueda incompleta');
        return data.total_count;
      };
      const total = await count('');
      const merged = await count(' is:merged');
      if (merged > total) throw new Error('conteos incoherentes');
      out.prs[repo] = { total, merged, fetchedAt: at };
    });
  }

  // PRs fusionados en repos ajenos (para "cada cuadro es un PR"): se reemplaza entero o se conserva entero
  if (previous?.activity) out.activity = previous.activity;
  if (config.activity) {
    await attempt('actividad', async () => {
      const q = encodeURIComponent(`is:pr is:merged is:public author:${config.author} -user:${config.author}`);
      const items = [];
      let total = 0;
      for (let page = 1; page <= 3; page++) {
        const data = await get(`/search/issues?per_page=100&page=${page}&q=${q}`);
        if (data.incomplete_results || !isCount(data.total_count) || !Array.isArray(data.items)) throw new Error('búsqueda incompleta');
        total = data.total_count;
        for (const it of data.items) {
          const repo = String(it.repository_url || '').split('/repos/')[1];
          const mergedAt = it.pull_request?.merged_at;
          if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !isCount(it.number) || !mergedAt) throw new Error('resultado inesperado');
          items.push({ repo, number: it.number, title: String(it.title || '').slice(0, 200), mergedAt });
        }
        if (page * 100 >= total) break;
      }
      items.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number);
      // un título con un nombre bloqueado no llega al snapshot (que está versionado en un repo público)
      out.activity = sanitize({ total, items, fetchedAt: at }, { list: loadList(), exclude: config.exclude || [], warn: log });
    });
  }

  // Forgejo (repos que ya no están en GitHub, como XCL): mismo snapshot, otra API
  if (config.forgejo?.base) {
    const forgejo = await collectForgejo({ config, previous: out, token: forgejoToken, fetchImpl, now, log, timeoutMs });
    out.stars = forgejo.data.stars;
    out.prs = forgejo.data.prs;
    calls += forgejo.calls;
    failures += forgejo.failures;
    // La actividad de GitHub ya no trae XCL: se conserva la historica del snapshot y se suman
    // los PRs de Forgejo, sin repetir por numero.
    const carried = (previous?.activity?.items || []).filter((i) => i?.url && String(i.url).startsWith(String(config.forgejo.base).replace(/\/+$/, '')));
    const merged = [...(out.activity?.items || []), ...carried, ...(forgejo.data.activity || [])];
    if (merged.length) {
      const byKey = new Map();
      for (const i of merged) if (i?.repo && isCount(i.number) && i.mergedAt) byKey.set(`${i.repo}#${i.number}`, i);
      const items = [...byKey.values()].sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number);
      out.activity = { total: items.length, items, fetchedAt: out.activity?.fetchedAt || at };
    }
  }

  // la fecha general solo avanza si todo se trajo en esta corrida: así nunca promete datos más nuevos que los que hay
  if (failures === 0) out.fetchedAt = at;
  return { data: out, calls, failures };
}

export async function main({ argv = process.argv.slice(2), env = process.env, log = console.log, fetchImpl = fetch } = {}) {
  const configUrl = new URL('../src/data/github-repos.json', import.meta.url);
  const snapshotUrl = new URL('../src/data/github-snapshot.json', import.meta.url);
  try {
    const config = JSON.parse(fs.readFileSync(configUrl, 'utf8'));
    let previous = null;
    try {
      previous = JSON.parse(fs.readFileSync(snapshotUrl, 'utf8'));
    } catch {
      log('[github-data] sin snapshot previo');
    }
    const { data, calls, failures } = await collect({ config, previous, token: env.GITHUB_TOKEN, forgejoToken: env.FORGEJO_TOKEN, log, fetchImpl });
    log(`[github-data] ${calls} llamadas, ${failures} fallos, token GitHub: ${env.GITHUB_TOKEN ? 'sí' : 'no'}, token Forgejo: ${env.FORGEJO_TOKEN ? 'sí' : 'no'}, datos completos al ${data.fetchedAt ?? 'nunca'}`);
    if (argv.includes('--write') || env.VERCEL || env.CI) fs.writeFileSync(snapshotUrl, `${JSON.stringify(data, null, 2)}\n`);
    else log('[github-data] local sin --write: no se modifica el snapshot versionado');
  } catch (error) {
    log(`[github-data] no se pudieron actualizar los datos (${error.message}); el build sigue con el snapshot`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
