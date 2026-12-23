import AdminForthAgentPlugin from '../index.js';

async function chatMeta(options: Record<string, unknown>) {
  const plugin = new AdminForthAgentPlugin({
    modes: [{ name: 'Default', completionAdapter: {} }],
    sessionResource: { resourceId: 'sessions' },
    turnResource: { resourceId: 'turns' },
    ...options,
  } as any);
  const config = { customization: { globalInjections: {} as any }, resources: [] };
  await plugin.modifyGlobalConfig({ config, codeInjector: { srcFoldersToSync: {}, allComponentNames: {} } } as any);
  return config.customization.globalInjections.header[0].meta.markdown;
}

test('sends charts, formulas and message HTML on and no extra sanitizer rules by default', async () => {
  expect(await chatMeta({})).toEqual({ charts: true, math: true, rawHtml: true, forbidTags: [], forbidAttributes: [], allowedUrlPattern: null });
});

test('sends chatSanitize lists and the pattern without the stateful g and y flags', async () => {
  const markdown = await chatMeta({
    charts: false,
    math: false,
    rawHtml: false,
    chatSanitize: { forbidTags: ['img'], forbidAttributes: ['hidden'], allowedUrlPattern: /^\/admin\//giy },
  });
  expect(markdown).toEqual({
    charts: false,
    math: false,
    rawHtml: false,
    forbidTags: ['img'],
    forbidAttributes: ['hidden'],
    allowedUrlPattern: { source: '^\\/admin\\/', flags: 'i' },
  });
});

test.each([
  [{ chatSanitize: { forbidTags: 'img' } }],
  [{ chatSanitize: { forbidAttributes: [1] } }],
  [{ chatSanitize: { allowedUrlPattern: '^/admin/' } }],
  [{ charts: 0 }],
  [{ math: 'off' }],
  [{ rawHtml: 'false' }],
])('refuses an invalid option %j at startup', async (options) => {
  await expect(chatMeta(options)).rejects.toThrow('AdminForthAgentPlugin');
});
