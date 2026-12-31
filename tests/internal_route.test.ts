import { resolveInternalRoute } from '../custom/internalRoute';
import { createNavigateUserTool } from '../tools/navigateUser.js';

describe('links to the admin panel under a base path', () => {
  beforeAll(() => {
    (globalThis as any).window = { location: { origin: 'https://host', href: 'https://host/admin/resource/posts?page=2' } };
  });
  afterAll(() => {
    delete (globalThis as any).window;
  });

  it.each([
    ['https://host/admin/mcp-confirm?id=7', '/mcp-confirm?id=7'],
    ['/admin/resource/posts', '/resource/posts'],
    ['/resource/posts', '/resource/posts'],
    ['/administrators', '/administrators'],
    ['/admin', '/'],
    ['#totals', '/resource/posts?page=2#totals'],
    ['https://other/admin/x', null],
    ['//other/admin/x', null],
  ])('routes %s to %s', (href, route) => {
    expect(resolveInternalRoute(href, '/admin')).toBe(route);
  });

  it('keeps the path when the panel is at the site root', () => {
    expect(resolveInternalRoute('/resource/posts#x', '')).toBe('/resource/posts#x');
  });

  it.each(['/admin/resource/posts?a=1', '/resource/posts?a=1'])('sends a chat surface one base for %s', async (targetPath) => {
    const result = await createNavigateUserTool().invoke(
      { targetPath },
      { context: { chatSurface: 'telegram', adminBaseUrl: '/admin/', adminPublicOrigin: 'https://host' } } as any,
    );

    expect(JSON.parse(result as string).url).toBe('https://host/admin/resource/posts?a=1');
  });
});
