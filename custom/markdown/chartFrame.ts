import type { Handler } from 'vega-tooltip';
import { CHART_FRAME_RUNTIME, CHART_FRAME_RUNTIME_HASH } from './chartFrameRuntime';
import type { ChartFrameFont, ChartFrameMessage, ChartFrameRender } from './chartFrameProtocol';
import { matchesUrlPattern } from './localOnly';
import { vegaLiteConfig } from './vegaTheme';

// A chart spec is a program the model wrote, so it runs in a sandboxed iframe (chart-frame/runtime.ts): an opaque
// origin without the admin's cookies or access to this page, and a CSP that allows no network.

export interface ChartFrame {
  update(): void;
  finalize(): void;
}

const PUBLIC_PATH = (import.meta.env.VITE_ADMINFORTH_PUBLIC_PATH || '').replace(/\/$/, '');
const RUNTIME_URL = new URL(`${PUBLIC_PATH}/assets/plugins/AdminForthAgentPlugin/chart-frame/${CHART_FRAME_RUNTIME}`, location.href).href;
const RUNTIME_READY_MS = 3000;
const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/;
const QUOTES_RE = /^['"]|['"]$/g;

let runtime: Promise<string | null> | null = null;
let tooltip: Promise<Handler> | null = null;
const fontFiles = new Map<string, Promise<ArrayBuffer | null>>();
const reported = new Set<string>();

function reportOnce(message: string) {
  if (!reported.has(message)) {
    reported.add(message);
    console.error(message);
  }
}

// The runtime is inlined: Chrome does not cache what a sandboxed frame loads, and a frame that loads nothing is not
// affected by Cross-Origin-Resource-Policy. style-src: vega-embed adds a <style>.
function frameHtml(script: string): string {
  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src '${CHART_FRAME_RUNTIME_HASH}'; style-src 'unsafe-inline'">`
    + '<style>*,::before,::after{box-sizing:border-box}html,body{margin:0;background:transparent;overflow:hidden;'
    + '-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}svg{display:block;vertical-align:middle}'
    + `.vega-embed{width:100%}</style></head><body><script>${script}</script></body></html>`;
}

// an opaque origin gets no CORS answer for a font, so the chat sends the font files of the chart's families
async function pageFonts(fontFamily: string): Promise<ChartFrameFont[]> {
  const families = new Set(fontFamily.split(',').map((family) => family.trim().replace(QUOTES_RE, '')));
  const faces: Omit<ChartFrameFont, 'source'>[] = [];
  for (const sheet of document.styleSheets) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of rules) {
      if (!(rule instanceof CSSFontFaceRule)) {
        continue;
      }
      const family = rule.style.getPropertyValue('font-family').trim().replace(QUOTES_RE, '');
      const src = CSS_URL_RE.exec(rule.style.getPropertyValue('src'));
      if (families.has(family) && src) {
        faces.push({
          url: new URL(src[2], sheet.href ?? location.href).href,
          family,
          descriptors: {
            weight: rule.style.getPropertyValue('font-weight') || 'normal',
            style: rule.style.getPropertyValue('font-style') || 'normal',
            unicodeRange: rule.style.getPropertyValue('unicode-range') || 'U+0-10FFFF',
          },
        });
      }
    }
  }
  const loaded = await Promise.all(faces.map(async (face) => {
    if (!fontFiles.has(face.url)) {
      fontFiles.set(face.url, fetch(face.url).then((response) => (response.ok ? response.arrayBuffer() : null), () => null));
    }
    const source = await fontFiles.get(face.url)!;
    return source && { ...face, source };
  }));
  return loaded.filter((font): font is ChartFrameFont => font !== null);
}

// the page would load an image field with the admin's cookies
function withoutImage(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('image' in value)) {
    return value;
  }
  const { image: _image, ...rest } = value as Record<string, unknown>;
  return Object.keys(rest).length ? rest : null;
}

function showTooltip(frame: HTMLIFrameElement, value: unknown, x: number, y: number) {
  tooltip ??= import('vega-tooltip').then(({ Handler }) => new Handler({ theme: 'af' }));
  void tooltip.then((handler) => {
    const box = frame.getBoundingClientRect();
    handler.call(null, { clientX: box.left + x, clientY: box.top + y } as MouseEvent, null, withoutImage(value));
  });
}

// in the same tab, as vega opened a mark link before
function openLink(href: string) {
  let url: URL;
  try {
    url = new URL(href, location.href);
  } catch {
    return;
  }
  if (url.origin === location.origin && matchesUrlPattern(url.href)) {
    location.assign(url.href);
  }
}

export function createChartFrame(container: HTMLElement, spec: Record<string, unknown>): ChartFrame {
  const frame = document.createElement('iframe');
  frame.className = 'af-md-vega-frame';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.title = typeof spec.title === 'string' ? spec.title : 'Chart';
  frame.tabIndex = -1;
  let port: MessagePort | null = null;
  let ready = false;
  let finalized = false;

  const send = async () => {
    const config = vegaLiteConfig(container);
    const colorScheme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    const message: ChartFrameRender = { spec, config, colorScheme, fonts: await pageFonts(config.font) };
    port?.postMessage(message);
  };

  const onMessage = ({ data }: MessageEvent<ChartFrameMessage>) => {
    if (data.type === 'ready') {
      ready = true;
      void send();
    } else if (data.type === 'height') {
      frame.style.height = `${data.height}px`;
      frame.dataset.afChartHeight = String(data.height);
    } else if (data.type === 'tooltip') {
      showTooltip(frame, data.value, data.x, data.y);
    } else if (data.type === 'link') {
      openLink(data.href);
    } else if (data.type === 'error') {
      console.error('Failed to render Vega-Lite block', data.message);
    }
  };

  // a frame that the DOM moved reloads, every load gets its own port
  const onLoad = () => {
    port?.close();
    ready = false;
    const channel = new MessageChannel();
    const loadPort = channel.port1;
    port = loadPort;
    port.onmessage = onMessage;
    frame.contentWindow!.postMessage(null, '*', [channel.port2]);
    // the runtime answers right away unless the page's CSP blocked it
    setTimeout(() => {
      if (!ready && port === loadPort) {
        reportOnce(`A chart did not start: allow its script with '${CHART_FRAME_RUNTIME_HASH}' in the script-src of the page's Content-Security-Policy, see Charts in the README of @adminforth/agent`);
      }
    }, RUNTIME_READY_MS);
  };
  const hideTooltip = () => tooltip && showTooltip(frame, null, 0, 0);

  runtime ??= fetch(RUNTIME_URL).then((response) => (response.ok ? response.text() : null), () => null);
  void runtime.then((script) => {
    if (script === null) {
      runtime = null;
      reportOnce(`Failed to load the chart runtime ${RUNTIME_URL}`);
    } else if (!finalized) {
      frame.srcdoc = frameHtml(script);
      frame.addEventListener('load', onLoad);
      frame.addEventListener('mouseleave', hideTooltip);
      container.replaceChildren(frame);
    }
  });

  return {
    update: () => void send(),
    finalize() {
      finalized = true;
      hideTooltip();
      frame.removeEventListener('load', onLoad);
      frame.removeEventListener('mouseleave', hideTooltip);
      port?.close();
      port = null;
    },
  };
}
