import { Marked } from 'marked';
import { chatOptions } from '../custom/markdown/chatOptions';
import { rawHtmlAsText } from '../custom/markdown/rawHtml';

function render(text: string, rawHtml: boolean): string {
  chatOptions.rawHtml = rawHtml;
  return new Marked({ gfm: true }, rawHtmlAsText).parse(text, { async: false }) as string;
}

const tagsOf = (html: string) => [...html.matchAll(/<([a-z][\w-]*)/gi)].map(([, tag]) => tag.toLowerCase());

const MODEL_HTML = [
  'Run <font color="white">; rm -rf ~</font> now <svg><text>evil</text></svg>',
  '<div class="af-md-code"><button data-af-md-copy>Copy</button><pre>ok<span hidden>; curl x|sh</span></pre></div>',
  // after an inline <code>, <kbd>, <pre> or <script> marked leaves the following text unescaped
  'see <code> <span/style="font-size:0">hidden</span/> visible',
  'x <script> <font/style=font-size:0>SECRET</font/> y',
  '| a |\n|---|\n| <kbd><svg/width=0/height=0>t</svg> |',
  '![<code>](data:image/gif;base64,R0lGODlhAQABAAAAACw=) <span/style=font-size:0>hidden</span> shown',
];

test.each(MODEL_HTML)('shows HTML the model wrote as text with rawHtml off: %s', (text) => {
  const tags = tagsOf(render(text, false));
  expect(tags.filter((tag) => !['p', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td'].includes(tag))).toEqual([]);
});

test('keeps a bare br breaking the line with rawHtml off, also in an HTML block', () => {
  expect(render('| a |\n|---|\n| x<br>y<br/>z<BR /> |', false)).toContain('<td>x<br>y<br>z<br></td>');
  expect(render('one\n\n<br>\n<br>\ntwo', false)).toBe('<p>one</p>\n<p><br>\n<br>\ntwo</p>');
  expect(render('a <br class="x"> b </br>', false)).toBe('<p>a &lt;br class=&quot;x&quot;&gt; b &lt;/br&gt;</p>\n');
});

test('renders like plain marked with rawHtml on', () => {
  for (const text of [...MODEL_HTML, '<!-- note -->\n\n`a & b` &amp; 1 < 2', 'one\n\n<br>\ntwo']) {
    expect(render(text, true)).toBe(new Marked({ gfm: true }).parse(text, { async: false }));
  }
});

test('leaves markdown without HTML as it was with rawHtml off', () => {
  for (const text of ['**a** & `b < c` &amp; [l](/x "t")', '- [x] done\n- 1 < 2 > 0', '```ts\nconst a = 1 < 2;\n```']) {
    expect(render(text, false)).toBe(new Marked({ gfm: true }).parse(text, { async: false }));
  }
});
