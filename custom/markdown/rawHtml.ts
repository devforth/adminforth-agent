import type { MarkedExtension } from 'marked';
import { chatOptions } from './chatOptions';

const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const ESCAPED_BR_RE = /&lt;br\s*\/?&gt;/gi;

export function escapeHtml(text: string): string {
  return text.replace(HTML_ESCAPE_RE, (char) => HTML_ESCAPES[char]);
}

// with rawHtml off, HTML the model wrote shows as text, only a bare <br> keeps breaking the line, e.g. in a table cell
export const rawHtmlAsText: MarkedExtension = {
  renderer: {
    html({ text, block }) {
      if (chatOptions.rawHtml) {
        return false;
      }
      const shown = escapeHtml(block ? text.trim() : text).replace(ESCAPED_BR_RE, '<br>');
      return block && shown !== '<br>' ? `<p>${shown}</p>` : shown;
    },
  },
  // after an inline <code>, <kbd>, <pre> or <script> marked passes the text that follows unescaped
  walkTokens(token) {
    if (!chatOptions.rawHtml && token.type === 'text' && 'escaped' in token && token.escaped) {
      token.escaped = false;
    }
  },
};
