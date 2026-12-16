import embed, { vega, type Result, type VisualizationSpec } from 'vega-embed';
import type { ChartFrameMessage, ChartFrameRender } from '../custom/markdown/chartFrameProtocol';

// Runs in the chart frame, see custom/markdown/chartFrame.ts

let port: MessagePort | null = null;
let result: Result | null = null;
const root = document.createElement('div');
document.body.append(root);

const post = (message: ChartFrameMessage) => port?.postMessage(message);

new ResizeObserver(() => post({ type: 'height', height: Math.ceil(root.getBoundingClientRect().height) })).observe(root);

// a file dropped on a chart would otherwise open in the frame
for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, (event) => event.preventDefault());
}

const loader = vega.loader();
loader.sanitize = async (uri, options) => {
  if (options?.context === 'href') {
    post({ type: 'link', href: String(uri) });
  }
  throw new Error(`Charts in the chat load no URLs: ${uri}`);
};

const fonts = new Set<string>();
let renders = 0;

async function render({ spec, config, colorScheme, fonts: fontFaces }: ChartFrameRender) {
  const id = ++renders;
  document.documentElement.style.colorScheme = colorScheme;
  // vega measures labels with the font
  await Promise.all(fontFaces.filter((font) => !fonts.has(font.url)).map((font) => {
    fonts.add(font.url);
    const face = new FontFace(font.family, font.source, font.descriptors);
    document.fonts.add(face);
    return face.load().catch(() => {});
  }));
  // usermeta.embedOptions would be merged over the options below
  const { usermeta: _usermeta, ...chartSpec } = spec;
  // vega sizes a container chart by the width of its element, so the new chart renders next to the old one
  const box = root.appendChild(document.createElement('div'));
  let next: Result;
  try {
    next = await embed(box, chartSpec as VisualizationSpec, {
      actions: false,
      renderer: 'svg',
      config,
      loader,
      // the frame's CSP has no 'unsafe-eval'
      ast: true,
      // the chat shows the tooltip, the frame would clip it
      // finalize() hides the tooltip with a null event
      tooltip: (_handler: unknown, event: MouseEvent | null, _item: unknown, value: unknown) => post({
        type: 'tooltip', value: event ? value ?? null : null, x: event?.clientX ?? 0, y: event?.clientY ?? 0,
      }),
    });
  } catch (error) {
    box.remove();
    post({ type: 'error', message: String(error) });
    return;
  }
  if (id !== renders) {
    box.remove();
    next.finalize();
    return;
  }
  const previous = result;
  result = next;
  root.replaceChildren(box);
  previous?.finalize();
  post({ type: 'rendered' });
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent || !event.ports[0]) {
    return;
  }
  port = event.ports[0];
  port.onmessage = ({ data }: MessageEvent<ChartFrameRender>) => void render(data);
  post({ type: 'ready' });
});
