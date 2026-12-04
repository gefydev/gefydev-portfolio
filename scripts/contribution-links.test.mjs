import test from 'node:test';
import assert from 'node:assert/strict';
import { contributionLinks } from '../src/data/contribution-links.mjs';

const xcl = { repo: 'xcl', url: 'https://git.xcl.st/xcl/xcl', archiveUrl: 'https://web.archive.org/web/20261202113125/https://github.com/xcl-dev/xcl/' };

test('XCL: dos links, Forgejo y copia archivada, sin «GitHub y Forgejo»', () => {
  for (const [lang, a, b] of [['es', 'Ver en Forgejo', 'Ver copia archivada'], ['en', 'View on Forgejo', 'View archived copy']]) {
    const l = contributionLinks(xcl, lang);
    assert.deepEqual(l.map((x) => x.label), [a, b]);
    assert.deepEqual(l.map((x) => x.href), [xcl.url, xcl.archiveUrl]);
    assert.ok(l.every((x) => !/GitHub y Forgejo|GitHub and Forgejo/.test(x.label + x.aria)));
  }
});

test('un repo de GitHub sin copia: un solo link, «Ver en GitHub»', () => {
  const l = contributionLinks({ repo: 'stremio-enhanced', url: 'https://github.com/REVENGE977/stremio-enhanced' }, 'es');
  assert.deepEqual(l.map((x) => x.label), ['Ver en GitHub']);
});

test('la ficha de XCL del proyecto usa los links del código', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/data/projects.ts', import.meta.url), 'utf8');
  assert.match(src, /archiveUrl: 'https:\/\/web\.archive\.org\/web\/20261202113125\/https:\/\/github\.com\/xcl-dev\/xcl\/'/);
});

test('el aria-label del botón «Código» de la tarjeta sigue al host real (es y en)', async () => {
  const { siteName } = await import('../src/data/contribution-links.mjs');
  const fs = await import('node:fs');
  const card = fs.readFileSync(new URL('../src/components/ProjectCard.astro', import.meta.url), 'utf8');
  assert.match(card, /en \$\{siteName\(project\.githubUrl\)\}/);
  assert.match(card, /on \$\{siteName\(project\.githubUrl\)\}/);
  assert.ok(!/ en GitHub`|on GitHub`/.test(card), 'quedó un «GitHub» fijo');
  assert.equal(siteName('https://git.xcl.st/xcl/xcl'), 'Forgejo');
  assert.equal(siteName('https://github.com/gefydev/spotifust'), 'GitHub');
  assert.equal(siteName(undefined), 'Forgejo');
});
