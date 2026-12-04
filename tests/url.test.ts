import { describe, it, expect } from 'vitest';
import { url } from '../src/lib/url';

describe('url', () => {
  it('works with base /', () => {
    expect(url('/blog/', '/')).toBe('/blog/');
  });
  it('prefixes a subpath base', () => {
    expect(url('/blog/', '/personal-site/')).toBe('/personal-site/blog/');
  });
  it('returns base for empty path', () => {
    expect(url('', '/personal-site/')).toBe('/personal-site/');
    expect(url('', '/')).toBe('/');
  });
  it('handles base without trailing slash and path without leading slash', () => {
    expect(url('blog/', '/personal-site')).toBe('/personal-site/blog/');
  });
});
