import { i18nInstance } from '@/i18n';
import { handleNotAuthorized } from '@/utils';
import { IMessage, IPart } from "./types";

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** fetch for the streamed endpoints. Like callAdminForthApi, it opens the login page when the session is over. */
export async function agentFetch(...args: Parameters<typeof fetch>): Promise<Response> {
  const response = await fetch(...args);
  if (response.status === 401) {
    await handleNotAuthorized();
  }
  return response;
}

/** Translates outside of components, where `$t` is not available. */
export function t(key: string, values: Record<string, unknown> = {}): string {
  return i18nInstance?.global.t(key, values) ?? key;
}

export function remToPx(rem: number): number {
  const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return rem * rootFontSize;
}

export function pxToRem(px: number): number {
  const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return px / rootFontSize;
}

// #app and the header make room for the docked chat, the header is gone after a logout
export function getLayoutElements(): HTMLElement[] {
  return [document.getElementById('app'), document.getElementById('af-header-nav')].filter(Boolean) as HTMLElement[];
}


export function getMessageParts(message: IMessage): IPart[] {
  return message.parts?.length
    ? message.parts
    : [{ text: '', type: 'reasoning', state: 'streaming' }];
}

function addNewLineBeforeTitles(text: string): string {
  return text.replace(/(\*\*[^*]+\*\*)/g, '\n\n$1');
}

export function extractTitleAndTextFromReasoning(reasoningText: string): { title: string | null; body: string } {
  const match = reasoningText.match(/^\*\*(.*?)\*\*(.*)$/s);

  if (!match) {
    return {
      title: null,
      body: addNewLineBeforeTitles(reasoningText)
    };
  }

  return {
    title: match[1].trim(),
    body: addNewLineBeforeTitles(match[2].trim())
  };
}