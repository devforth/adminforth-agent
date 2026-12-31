/** The path for router.push of a link to the admin panel, null for a link to another site. */
export function resolveInternalRoute(href: string, routerBase: string): string | null {
  const url = new URL(href, href.startsWith('#') ? window.location.href : `${window.location.origin}/`);
  if (url.origin !== window.location.origin) {
    return null;
  }
  // router.push adds the base itself, a link may come with it (a full url) or without it (/resource/posts)
  const hasBase = `${url.pathname}/`.startsWith(`${routerBase}/`);
  const path = hasBase ? url.pathname.slice(routerBase.length) || '/' : url.pathname;

  return `${path}${url.search}${url.hash}`;
}
