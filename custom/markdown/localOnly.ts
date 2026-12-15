import DOMPurify from 'dompurify';
import type { vega as VegaModule } from 'vega-embed';

// Model output can be steered by text planted in records the agent read, so nothing in a message may load a URL of
// another origin by itself: the URL could carry what the agent read out of the browser without a click.
// HTML links stay, they open only on click.
const RESOURCE_URL_ATTRS = new Set(['src', 'srcset', 'poster', 'background', 'href', 'xlink:href']);
// url(), image() and CSS escapes, which could spell them
const CSS_RESOURCE_RE = /\\|(?:url|image|image-set)\s*\(/i;
// position could lift a message out of the chat and cover the whole admin
const CSS_OVERLAY_RE = /position\s*:\s*(?:fixed|absolute|sticky)/i;

export function isLocalUrl(value: string): boolean {
  try {
    const url = new URL(value, location.href);
    return url.protocol === 'data:' || url.protocol === 'blob:' || url.origin === location.origin;
  } catch {
    return false;
  }
}

// an own instance, the hook must not change how the rest of the SPA sanitizes
const purify = DOMPurify();
purify.addHook('uponSanitizeAttribute', (node, data) => {
  if (data.attrName === 'style') {
    data.keepAttr = !CSS_RESOURCE_RE.test(data.attrValue) && !CSS_OVERLAY_RE.test(data.attrValue);
  } else if (RESOURCE_URL_ATTRS.has(data.attrName) && !(data.attrName === 'href' && node instanceof HTMLAnchorElement)) {
    data.keepAttr = data.attrName !== 'srcset' && isLocalUrl(data.attrValue);
  }
});

export function sanitizeHtml(html: string): string {
  // a style element could @import or url() anything; form controls could fake a login that posts elsewhere
  return purify.sanitize(html, { FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select'] });
}

// a Vega loader which refuses data and image URLs of another origin
export function localOnlyLoader(vega: typeof VegaModule) {
  const loader = vega.loader();
  const sanitize = loader.sanitize.bind(loader);
  loader.sanitize = async (uri, options) => {
    const result = await sanitize(uri, options);
    if (!isLocalUrl(result.href)) {
      throw new Error(`Chart URL of another origin is blocked: ${result.href}`);
    }
    return result;
  };
  return loader;
}
