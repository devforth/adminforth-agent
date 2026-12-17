import type { IMarkdownOptions } from '../types';

// a module of its own, so that dompurify stays out of the first-screen chunk that imports this
export const chatOptions: IMarkdownOptions = { charts: true, math: true, rawHtml: true, forbidTags: [], forbidAttributes: [], allowedUrlPattern: null };
