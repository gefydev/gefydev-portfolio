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
// Cloudflare le pone un desafío («Just a moment…», HTTP 403 con cf-mitigated: challenge) a las IP de datacenter
// (GitHub Actions, Vercel): ahí Forgejo queda «omitido», no es un fallo, y se conserva lo último bueno. La lectura
// real la hace el servidor de OpenBot (ver ESTADO.md del proyecto).
const OMITIDO = Symbol('omitido');
export async function collectForgejo({ config, previous, token, fetchImpl = fetch, now = () => new Date(), log = console.log, timeoutMs = 8000 }) {
  const fj = config?.forgejo;
  const out = { stars: { ...previous?.stars }, prs: { ...previous?.prs }, activity: null };
  // lo que se leyó de verdad en esta corrida (sin mezclar con lo conservado)
  const live = { stars: {}, prs: {}, activity: new Map(), privados: new Set(), noPublicos: new Set(), confirmados: new Set(), publicos: null };
  // mismos PRs para "cada cuadro es un PR": el numero y el titulo son los de siempre, el link apunta a Forgejo
  const addActivity = (repo, it) =>
    live.activity.set(`${repo}#${it.number}`, {
      repo,
      number: it.number,
      title: String(it.title || '').slice(0, 200),
      mergedAt: it.pull_request.merged_at,
      url: `${base}/${repo}/pulls/${it.number}`,
      source: 'forgejo'
    });
  if (!fj?.base) return { data: out, calls: 0, failures: 0, skipped: 0, live };
  const base = String(fj.base).replace(/\/+$/, '');
  // Desde IP de datacenter Cloudflare desafía a git.xcl.st: `forgejo.api` apunta al caché (forgejo-cache) que lee desde una IP
  // que no se desafía y exige el mismo token. `base` sigue siendo el de los links y el de `source`.
  const apiBase = String(fj.api || fj.base).replace(/\/+$/, '');
  const author = String(fj.author || config.author || '').toLowerCase();
  const at = now().toISOString();
  let calls = 0;
  let failures = 0;
  let skipped = 0;

  async function get(path) {
    if (!token) throw Object.assign(new Error('sin FORGEJO_TOKEN'), { [OMITIDO]: true });
    calls += 1;
    const res = await fetchImpl(`${apiBase}${path}`, {
      headers: { accept: 'application/json', authorization: `token ${token}`, 'user-agent': 'portfolio-build' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    const challenge = res.headers?.get?.('cf-mitigated') === 'challenge';
    if (challenge || (res.status === 403 && /text\/html/i.test(res.headers?.get?.('content-type') || ''))) {
      throw Object.assign(new Error('desafío de Cloudflare (IP de datacenter)'), { [OMITIDO]: true });
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }

  // Total que informa el server (X-Total-Count); null si no hay header o no es un número válido. Una sola lectura.
  const totalInformado = (res) => {
    const raw = res.headers?.get?.('x-total-count');
    if (raw == null || raw === '') return null;
    const h = Number(raw);
    return Number.isInteger(h) && h >= 0 ? h : null;
  };
  // ¿terminó la lista? Con total informado: cubierto = terminó; una página corta antes del total es lectura
  // incompleta (error). Sin total: página corta = terminó, página llena = hay más.
  const terminoLista = (total, acumulado, largo) => {
    if (total !== null) {
      if (acumulado >= total) return true;
      if (largo < 50) throw new Error(`la lista terminó antes del total informado (${acumulado} de ${total}): lectura incompleta`);
      return false;
    }
    return largo < 50;
  };

  // visibilidad de un repo (una sola llamada por repo): solo se publica lo de repos que Forgejo declara públicos
  // (private === false). Confirmado privado = se saca todo lo suyo, también lo guardado; sin dato = no se publica nada nuevo.
  const metas = new Map();
  async function meta(repo) {
    if (!metas.has(repo)) metas.set(repo, (async () => (await get(`/api/v1/repos/${repo}`)).json())());
    return metas.get(repo);
  }
  async function exigirPublico(repo) {
    const data = await meta(repo);
    if (data?.private === false) {
      live.confirmados.add(repo);
      return data;
    }
    live.noPublicos.add(repo);
    if (data?.private === true) {
      live.privados.add(repo);
      delete out.stars[repo];
      delete out.prs[repo];
    }
    throw Object.assign(new Error(`${repo} no es público (o no se pudo confirmar)`), { [OMITIDO]: true });
  }

  async function attempt(label, fn) {
    try {
      await fn();
    } catch (error) {
      if (error?.[OMITIDO]) {
        skipped += 1;
        log(`[github-data] ${label}: omitido (${error.message}); se conserva el valor anterior`);
        return;
      }
      failures += 1;
      log(`[github-data] ${label}: ${error.message}; se conserva el valor anterior`);
    }
  }

  for (const repo of fj.stars || []) {
    await attempt(`stars de ${repo} (Forgejo)`, async () => {
      const data = await exigirPublico(repo);
      if (!isCount(data?.stars_count)) throw new Error('respuesta inesperada');
      out.stars[repo] = live.stars[repo] = { value: data.stars_count, fetchedAt: at, source: base };
    });
  }

  for (const repo of fj.prs || []) {
    await attempt(`PRs en ${repo} (Forgejo)`, async () => {
      await exigirPublico(repo);
      // created_by filtra en el server; se valida igual cada PR para no contar los de otra persona
      const q = `?state=all&type=pullrequests&created_by=${encodeURIComponent(fj.author || '')}&limit=50`;
      const items = [];
      let total = null;
      let completo = false;
      for (let page = 1; page <= 10; page++) {
        const res = await get(`/api/v1/repos/${repo}/issues${q}&page=${page}`);
        const list = await res.json();
        if (!Array.isArray(list)) throw new Error('respuesta inesperada');
        if (total === null) total = totalInformado(res);
        items.push(...list);
        if (terminoLista(total, items.length, list.length)) { completo = true; break; }
      }
      if (!completo) throw new Error(`demasiados PRs en ${repo} (más de 500): lectura incompleta`);
      for (const it of items) {
        if (!it?.pull_request || String(it.user?.login || '').toLowerCase() !== author) throw new Error('el filtro por autor no se respetó');
      }
      const count = total ?? items.length;
      const mergedItems = items.filter((it) => it.pull_request?.merged === true && it.pull_request?.merged_at);
      if (mergedItems.length > count) throw new Error('conteos incoherentes');
      out.prs[repo] = live.prs[repo] = { total: count, merged: mergedItems.length, fetchedAt: at, source: base };
      // mismos PRs para "cada cuadro es un PR": el numero y el titulo son los de siempre, el link apunta a Forgejo
      for (const it of mergedItems) addActivity(repo, it);
    });
  }

  // PRs del autor en TODOS los repos públicos de la instancia (no solo los de la lista).
  // La búsqueda global (/repos/issues/search) de esta versión de Forgejo (13.x, API de Gitea 1.22) NO tiene filtro por
  // autor: ignora `created_by` y `poster` y devuelve los PRs de cualquiera (comprobado contra git.xcl.st). Por eso se
  // recorren los repos visibles y se pide, repo por repo, /repos/{repo}/issues, que sí filtra por `created_by`.
  // Ventajas: no depende de qué usuario es el dueño del token, «público» sale de la lista de repos (private === false,
  // sin una llamada extra por repo) y cada PR se valida igual por autor del lado del script.
  // Si falla o la API no lo ofrece, queda lo de los repos configurados y el valor anterior; nunca baja la lista.
  if (fj.activity !== false && (fj.prs || []).length) {
    await attempt('PRs en todos los repos públicos (Forgejo)', async () => {
      const repos = [];
      let completo = false;
      for (let page = 1; page <= 10; page++) {
        // se piden solo los públicos (`private=false`) y igual se filtra acá: el server no se da por hecho
        const resp = await get(`/api/v1/repos/search?private=false&limit=50&page=${page}`);
        const res = await resp.json();
        if (!Array.isArray(res?.data)) throw new Error('respuesta inesperada');
        repos.push(...res.data);
        if (terminoLista(totalInformado(resp), repos.length, res.data.length)) { completo = true; break; }
      }
      if (!completo) throw new Error('demasiados repos (más de 500): lectura incompleta');
      // el snapshot vive en un repo público: solo entran repos que Forgejo declara públicos (private === false).
      // Si no se puede confirmar, el repo queda afuera.
      // lo que el detalle del repo ya dijo (no público) prevalece sobre la lista
      const publicos = [...new Set(repos.filter((r) => r?.private === false && typeof r.full_name === 'string' && r.full_name.includes('/') && !live.noPublicos.has(r.full_name)).map((r) => r.full_name))];
      live.publicos = new Set(publicos); // lista completa y confirmada: lo guardado de repos fuera de ella deja de publicarse
      const q = `?state=all&type=pulls&created_by=${encodeURIComponent(fj.author || '')}&limit=50`;
      const found = [];
      for (const full of publicos) {
        let completoRepo = false;
        let nRepo = 0;
        let totalRepo = null;
        for (let page = 1; page <= 10; page++) {
          const resp = await get(`/api/v1/repos/${full}/issues${q}&page=${page}`);
          const list = await resp.json();
          if (!Array.isArray(list)) throw new Error('respuesta inesperada');
          nRepo += list.length;
          if (totalRepo === null) totalRepo = totalInformado(resp);
          for (const it of list) {
            // el filtro del server no se da por hecho: cada PR tiene que ser del autor
            if (!it?.pull_request || String(it.user?.login || '').toLowerCase() !== author) throw new Error('el filtro por autor no se respetó');
            found.push([full, it]);
          }
          if (terminoLista(totalRepo, nRepo, list.length)) { completoRepo = true; break; }
        }
        if (!completoRepo) throw new Error(`demasiados PRs en ${full} (más de 500): lectura incompleta`);
      }
      for (const [full, it] of found) {
        if (it.pull_request.merged === true && it.pull_request.merged_at) addActivity(full, it);
      }
    });
  }
  // la confirmación de privacidad prevalece sobre cualquier ruta que haya leído PRs de ese repo
  for (const [k, v] of live.activity) if (live.noPublicos.has(v.repo)) live.activity.delete(k);
  if (live.activity.size) out.activity = [...live.activity.values()];

  return { data: out, calls, failures, skipped, live };
}

// XCL vive en dos lugares: lo que quedó en GitHub (config.forgejo.github[repo]) y lo nuevo en Forgejo. El sitio
// muestra la SUMA. Cada parte guarda su último valor bueno en snapshot[...].parts y solo se pisa con una lectura
// válida: un error, un repo bloqueado (HTTP 451), archivado o que responde 0 de golpe nunca baja la cuenta.
const part = (entry, which) => entry?.parts?.[which] ?? null;

export async function collectEspejo({ config, previous, fetchImpl = fetch, now = () => new Date(), log = console.log, timeoutMs = 8000, token, live }) {
  const fj = config?.forgejo;
  const espejos = fj?.github || {};
  const at = now().toISOString();
  const out = { stars: {}, prs: {}, items: [] };
  let calls = 0;
  let failures = 0;
  let skipped = 0;

  async function get(path) {
    calls += 1;
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'portfolio-build', 'x-github-api-version': '2022-11-28' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetchImpl(`${API}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    // 451 = repo bloqueado por motivos legales (xcl-dev/xcl): es esperado, queda «omitido» y no cuenta como fallo
    if (res.status === 451) throw Object.assign(new Error('HTTP 451, repo bloqueado'), { [OMITIDO]: true });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  for (const [key, gh] of Object.entries(espejos)) {
    const prevStars = previous?.stars?.[key];
    const prevPrs = previous?.prs?.[key];
    // sin partes guardadas (snapshot de antes de sumar): lo publicado venía de GitHub
    // con `parts`, un github null explícito significa «falta» (no se toma el total previo, que puede ser todo de Forgejo)
    let ghStars = prevStars?.parts ? part(prevStars, 'github') : prevStars ? { value: prevStars.value, fetchedAt: prevStars.fetchedAt } : null;
    let ghPrs = prevPrs?.parts ? part(prevPrs, 'github') : prevPrs ? { total: prevPrs.total, merged: prevPrs.merged, fetchedAt: prevPrs.fetchedAt } : null;
    let vivo = false;
    let omitidoGh = null;
    try {
      const repo = await get(`/repos/${gh}`);
      if (repo.private || repo.archived || repo.disabled || !isCount(repo.stargazers_count)) throw new Error('archivado, privado o respuesta inesperada');
      vivo = true;
      // 0 de golpe sobre un valor bueno es un error de lectura, no un dato
      if (!(repo.stargazers_count === 0 && ghStars?.value > 0)) ghStars = { value: repo.stargazers_count, fetchedAt: at };
      else log(`[github-data] stars de ${gh}: 0 sobre ${ghStars.value}; se conserva el último valor bueno`);
    } catch (error) {
      if (error?.[OMITIDO]) omitidoGh = error; // se cuenta como omitido más abajo, solo si hay respaldo de las dos partes
      else log(`[github-data] ${gh} (GitHub) no está disponible (${error.message}); se usa el último valor bueno`);
    }
    if (vivo) {
      try {
        const count = async (extra) => {
          const q = encodeURIComponent(`is:pr is:public author:${config.author} repo:${gh}${extra}`);
          const data = await get(`/search/issues?per_page=1&q=${q}`);
          if (data.incomplete_results || !isCount(data.total_count)) throw new Error('búsqueda incompleta');
          return data.total_count;
        };
        const total = await count('');
        const merged = await count(' is:merged');
        if (merged > total) throw new Error('conteos incoherentes');
        if (total === 0 && ghPrs?.total > 0) log(`[github-data] PRs en ${gh}: 0 sobre ${ghPrs.total}; se conserva el último valor bueno`);
        else ghPrs = { total, merged, fetchedAt: at };
      } catch (error) {
        log(`[github-data] PRs en ${gh} (GitHub): ${error.message}; se usa el último valor bueno`);
      }
    }
    // sin ningún valor bueno de GitHub (ni leído ni guardado) la suma sería falsa: cuenta como fallo
    // repo de Forgejo confirmado privado: nada suyo se publica ni se restaura, antes de cualquier fallback
    const privado = live?.privados?.has(key);
    if (omitidoGh) {
      if (ghStars && ghPrs) {
        skipped += 1;
        log(`[github-data] ${gh} (GitHub): omitido (${omitidoGh.message}); se usa el último valor bueno`);
      } else log(`[github-data] ${gh} (GitHub): ${omitidoGh.message} y no hay valor guardado de las dos partes`);
    }
    if (!ghStars || !ghPrs) {
      failures += 1;
      log(`[github-data] ${gh}: GitHub no respondió y no hay valor guardado; la fecha general no avanza`);
      // no se publica una suma falsa (0 + lo de Forgejo): queda lo que había antes, o nada
      const sinForgejo = (prev, g, mk) => (!prev ? null : privado ? (g ? mk(g) : null) : prev);
      out.stars[key] = sinForgejo(prevStars, ghStars, (g) => ({ value: g.value, fetchedAt: g.fetchedAt, parts: { github: g, forgejo: { value: 0, fetchedAt: null } } }));
      out.prs[key] = sinForgejo(prevPrs, ghPrs, (g) => ({ total: g.total, merged: g.merged, fetchedAt: g.fetchedAt, parts: { github: g, forgejo: { total: 0, merged: 0, fetchedAt: null } } }));
      continue;
    }
    // igual que en GitHub: 0 de golpe sobre un valor bueno es un error de lectura y se conserva el último valor
    const keep = (liveVal, prevVal, fields, label) => {
      if (!liveVal) return prevVal ?? null;
      if (prevVal && fields.every((k) => liveVal[k] === 0) && fields.some((k) => prevVal[k] > 0)) {
        log(`[github-data] ${label} (Forgejo): 0 sobre un valor bueno; se conserva el último valor`);
        return prevVal;
      }
      return liveVal;
    };
    const fjStars = (privado ? null : keep(live?.stars?.[key], part(prevStars, 'forgejo'), ['value'], `stars de ${key}`)) ?? { value: 0, fetchedAt: null };
    const fjPrs = (privado ? null : keep(live?.prs?.[key], part(prevPrs, 'forgejo'), ['total', 'merged'], `PRs en ${key}`)) ?? { total: 0, merged: 0, fetchedAt: null };
    const newest = (...xs) => xs.map((x) => x?.fetchedAt).filter(Boolean).sort().pop() ?? at;
    out.stars[key] = { value: (ghStars?.value ?? 0) + fjStars.value, fetchedAt: newest(ghStars, fjStars), parts: { github: ghStars, forgejo: fjStars } };
    out.prs[key] = { total: (ghPrs?.total ?? 0) + fjPrs.total, merged: (ghPrs?.merged ?? 0) + fjPrs.merged, fetchedAt: newest(ghPrs, fjPrs), parts: { github: ghPrs, forgejo: fjPrs } };
  }
  return { data: out, calls, failures, skipped };
}

export async function collect({ config, previous, token, forgejoToken, fetchImpl = fetch, now = () => new Date(), log = console.log, timeoutMs = 8000 }) {
  const out = { fetchedAt: previous?.fetchedAt ?? null, stars: { ...previous?.stars }, prs: { ...previous?.prs } };
  const at = now().toISOString();
  let calls = 0;
  let failures = 0;
  let skipped = 0;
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
    skipped += forgejo.skipped;
    // repos con parte en GitHub y parte en Forgejo: se suman las dos, cada una con su último valor bueno
    if (config.forgejo.github) {
      const espejo = await collectEspejo({ config, previous, fetchImpl, now, log, timeoutMs, token, live: forgejo.live });
      Object.assign(out.stars, espejo.data.stars);
      Object.assign(out.prs, espejo.data.prs);
      for (const k of Object.keys(out.stars)) if (out.stars[k] == null) delete out.stars[k];
      for (const k of Object.keys(out.prs)) if (out.prs[k] == null) delete out.prs[k];
      calls += espejo.calls;
      failures += espejo.failures;
      skipped += espejo.skipped;
    }
    // Cada PR lleva su origen (`source`: de dónde vino el dato) y un link que tiene que andar:
    // - Forgejo leído hoy: link a su PR en Forgejo.
    // - GitHub leído hoy: link a GitHub (los del repo espejo se muestran con el nombre del repo de Forgejo).
    // - GitHub histórico de un repo que hoy no responde (HTTP 451): sigue como `github`, con la copia archivada
    //   como link o sin link (`url: null`). Un PR viejo con link a Forgejo sin `source` es de GitHub (Forgejo no
    //   tiene esos PRs) y pierde ese link.
    const baseUrl = String(config.forgejo.base).replace(/\/+$/, '');
    const alias = Object.fromEntries(Object.entries(config.forgejo.github || {}).map(([k, gh]) => [gh, k]));
    const mirrors = new Set(Object.keys(config.forgejo.github || {}));
    const normalize = (i) => {
      if (!i) return null;
      if (i.source) return i;
      if (i.url && String(i.url).startsWith(baseUrl)) return { ...i, source: 'github', url: null };
      if (alias[i.repo]) return { ...i, repo: alias[i.repo], url: i.url || `https://github.com/${i.repo}/pull/${i.number}`, source: 'github' };
      return { ...i, source: 'github' };
    };
    const previousItems = (previous?.activity?.items || []).map(normalize);
    // lo guardado de Forgejo solo sigue si el repo no se confirmó privado ni quedó fuera de la lista pública completa
    const visible = (i) => {
      if (forgejo.live.privados.has(i.repo)) return false;
      if (i.source !== 'forgejo' || !forgejo.live.publicos) return true;
      return forgejo.live.publicos.has(i.repo) || forgejo.live.confirmados.has(i.repo);
    };
    const carried = previousItems.filter((i) => (i.source === 'forgejo' || mirrors.has(i.repo)) && visible(i));
    const fromGithub = (out.activity?.items || []).map(normalize).filter(visible);
    // primero lo leído hoy, al final lo guardado
    const merged = [...(forgejo.data.activity || []), ...fromGithub, ...carried];
    // también cuando queda vacía: si lo único guardado era de un repo que pasó a privado, no se conserva sin filtrar
    if (merged.length || previous?.activity?.items?.length || out.activity?.items?.length) {
      // dentro de una fuente el número es único; entre fuentes (Forgejo numera desde 1, GitHub no) solo se
      // reconoce el mismo PR por título y fecha de fusión
      const seen = new Set();
      const norm = (t) => String(t || '').trim().toLowerCase();
      const unique = [];
      for (const i of merged) {
        if (!(i?.repo && isCount(i.number) && i.mergedAt)) continue;
        const a = `${i.source}:${i.repo}#${i.number}`;
        const b = `${i.repo}|${norm(i.title)}|${i.mergedAt}`;
        if (seen.has(a) || seen.has(b)) continue;
        seen.add(a); seen.add(b);
        unique.push(i);
      }
      const items = unique.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number);
      // el snapshot es público: lo de Forgejo pasa por la misma lista de bloqueo que lo de GitHub
      out.activity = sanitize({ total: items.length, items, fetchedAt: out.activity?.fetchedAt || at }, { list: loadList(), exclude: config.exclude || [], warn: log });
    }
  }

  // la fecha general solo avanza si todo se trajo en esta corrida: así nunca promete datos más nuevos que los que hay
  if (failures === 0) out.fetchedAt = at;
  return { data: out, calls, failures, skipped };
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
    const { data, calls, failures, skipped } = await collect({ config, previous, token: env.GITHUB_TOKEN, forgejoToken: env.FORGEJO_TOKEN, log, fetchImpl });
    log(`[github-data] ${calls} llamadas, ${failures} fallos, ${skipped} omitidos, token GitHub: ${env.GITHUB_TOKEN ? 'sí' : 'no'}, token Forgejo: ${env.FORGEJO_TOKEN ? 'sí' : 'no'}, datos completos al ${data.fetchedAt ?? 'nunca'}`);
    if (argv.includes('--write') || env.VERCEL || env.CI) fs.writeFileSync(snapshotUrl, `${JSON.stringify(data, null, 2)}\n`);
    else log('[github-data] local sin --write: no se modifica el snapshot versionado');
  } catch (error) {
    log(`[github-data] no se pudieron actualizar los datos (${error.message}); el build sigue con el snapshot`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
