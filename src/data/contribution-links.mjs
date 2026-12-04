// Links de la ficha de cada contribución. Se decide por el host del repo: GitHub o Forgejo. Si tiene una copia
// archivada (repo que GitHub bloqueó), se suma como segundo link.
const host = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

/** Nombre del sitio del repo según su host: GitHub o Forgejo */
export const siteName = (url) => (host(url) === 'github.com' ? 'GitHub' : 'Forgejo');

export function contributionLinks(item, lang) {
  const es = lang === 'es';
  const name = siteName(item.url);
  const github = name === 'GitHub';
  const links = [
    {
      kind: github ? 'github' : 'forgejo',
      href: item.url,
      label: es ? `Ver en ${name}` : `View on ${name}`,
      aria: es ? `Ver repositorio ${item.repo} en ${name}` : `View ${item.repo} repository on ${name}`
    }
  ];
  if (item.archiveUrl) {
    links.push({
      kind: 'archive',
      href: item.archiveUrl,
      label: es ? 'Ver copia archivada' : 'View archived copy',
      aria: es ? `Ver copia archivada del repositorio ${item.repo}` : `View archived copy of the ${item.repo} repository`
    });
  }
  return links;
}
