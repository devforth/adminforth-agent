export interface ChartFrameFont {
  url: string;
  family: string;
  source: ArrayBuffer;
  descriptors: FontFaceDescriptors;
}

export interface ChartFrameRender {
  spec: Record<string, unknown>;
  config: Record<string, unknown>;
  colorScheme: 'light' | 'dark';
  fonts: ChartFrameFont[];
}

export type ChartFrameMessage =
  | { type: 'ready' }
  | { type: 'rendered' }
  | { type: 'error'; message: string }
  | { type: 'height'; height: number }
  | { type: 'tooltip'; value: unknown; x: number; y: number }
  | { type: 'link'; href: string };
