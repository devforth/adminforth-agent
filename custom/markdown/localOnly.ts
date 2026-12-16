import DOMPurify from 'dompurify';
import type { vega as VegaModule } from 'vega-embed';
import type { formatValue as FormatValue } from 'vega-tooltip';
import { chatOptions } from './chatOptions';

// Model output can be steered by text planted in records the agent read, so nothing in a message may load a URL of
// another origin by itself: the URL could carry what the agent read out of the browser without a click.
// HTML links stay, they open only on click.
const RESOURCE_URL_ATTRS = new Set(['src', 'srcset', 'poster', 'background', 'href', 'xlink:href', 'action', 'formaction']);
// url(), image() and CSS escapes, which could spell them
const CSS_RESOURCE_RE = /\\|\/\*|(?:url|image|image-set)\s*\(/i;
// position could lift a message out of the chat and cover the whole admin
const CSS_OVERLAY_RE = /position\s*:\s*(?:fixed|absolute|sticky|var\s*\()/i;
// SVG presentation attributes are parsed as CSS
const CSS_FETCH_RE = /\\|(?:image|image-set|src)\s*\(/i;
const CSS_URL_RE = /url\(\s*(['"]?)([^'")]*)\1\s*\)/gi;
const CSS_URL_START_RE = /url\s*\(/i;

// The renderer's own markup goes into its slots after the message HTML is sanitized: parsed together, an unclosed
// message element would be copied, with its attributes, into the markup that follows it.
export const OWN_ATTR = 'data-af-md-own';
const OWN_KEY = crypto.getRandomValues(new Uint32Array(2)).join('');

export interface OwnMarkup {
  tag: 'div' | 'span';
  html: string;
}

let urlPattern: RegExp | null | undefined;

export function isLocalUrl(value: string): boolean {
  try {
    const url = new URL(value, location.href);
    return url.protocol === 'data:' || url.protocol === 'blob:' || url.origin === location.origin;
  } catch {
    return false;
  }
}

function matchesUrlPattern(value: string): boolean {
  urlPattern ??= chatOptions.allowedUrlPattern && new RegExp(chatOptions.allowedUrlPattern.source, chatOptions.allowedUrlPattern.flags);
  if (!urlPattern || value.startsWith('#')) {
    return true;
  }
  try {
    const url = new URL(value, location.href);
    return url.origin === location.origin && urlPattern.test(url.pathname + url.search + url.hash);
  } catch {
    return false;
  }
}

function isPageUrl(value: string): boolean {
  try {
    const url = new URL(value, location.href);
    return url.origin === location.origin && url.pathname === location.pathname && url.search === location.search;
  } catch {
    return false;
  }
}

function cssLoadsOtherPage(value: string): boolean {
  if (CSS_FETCH_RE.test(value) || CSS_URL_START_RE.test(value.replace(CSS_URL_RE, ''))) {
    return true;
  }
  return [...value.matchAll(CSS_URL_RE)].some(([, , url]) => !isPageUrl(url));
}

// an own instance, the hook must not change how the rest of the SPA sanitizes
const purify = DOMPurify();
purify.addHook('uponSanitizeAttribute', (node, data) => {
  if (data.attrName === 'style') {
    data.keepAttr = !CSS_RESOURCE_RE.test(data.attrValue) && !CSS_OVERLAY_RE.test(data.attrValue);
  } else if (RESOURCE_URL_ATTRS.has(data.attrName)) {
    data.keepAttr = data.attrName !== 'srcset' && matchesUrlPattern(data.attrValue)
      && ((data.attrName === 'href' && node instanceof HTMLAnchorElement) || isLocalUrl(data.attrValue));
  } else if (node instanceof SVGElement && !data.attrName.startsWith('aria-') && cssLoadsOtherPage(data.attrValue)) {
    data.keepAttr = false;
  }
});
// a style element could @import or url() anything; form controls could fake a login that posts elsewhere;
// a dialog or a popover opens above the whole admin
const FORBID_TAGS = ['style', 'form', 'textarea', 'select', 'dialog'];
const FORBID_ATTR = ['popover', 'popovertarget', 'popovertargetaction', 'commandfor', 'command'];

function sanitizeToFragment(html: string, forbidTags: string[], forbidAttr: string[]): DocumentFragment {
  return purify.sanitize(html, { FORBID_TAGS: forbidTags, FORBID_ATTR: forbidAttr, RETURN_DOM_FRAGMENT: true })!;
}

export function ownSlot(tag: 'div' | 'span', index: number): string {
  return `<${tag} ${OWN_ATTR}="${OWN_KEY}:${index}"></${tag}>`;
}

export function sanitizeMessage(html: string, own: OwnMarkup[]): DocumentFragment {
  const fragment = sanitizeToFragment(html, [...FORBID_TAGS, 'input', ...chatOptions.forbidTags], [...FORBID_ATTR, ...chatOptions.forbidAttributes]);
  const filled = new Set<number>();
  for (const slot of fragment.querySelectorAll(`[${OWN_ATTR}]`)) {
    const [key, index] = slot.getAttribute(OWN_ATTR)!.split(':');
    const markup = own[Number(index)];
    // a message tag left open right before a slot swallows the slot's attribute
    if (key === OWN_KEY && markup && slot.localName === markup.tag && slot.attributes.length === 1 && !filled.has(Number(index))) {
      filled.add(Number(index));
      slot.replaceChildren(sanitizeToFragment(markup.html, FORBID_TAGS, FORBID_ATTR));
    } else {
      slot.removeAttribute(OWN_ATTR);
    }
  }
  return fragment;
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

// vega-tooltip shows a field named image as an <img>
export function localOnlyTooltip(formatValue: typeof FormatValue): typeof FormatValue {
  return (value, valueToHtml, maxDepth, baseURL) => {
    const image = value?.image == null ? null : String(value.image);
    return formatValue(
      image !== null && !(isLocalUrl(image) && matchesUrlPattern(image)) ? { ...value, image: undefined } : value,
      valueToHtml,
      maxDepth,
      baseURL,
    );
  };
}
