import { describe, it, expect } from 'vitest';
// @ts-expect-error plain JS module
import { findEmails, findBadLinks, findMissing } from '../scripts/check-dist.mjs';

describe('findEmails', () => {
  it('detects an email', () => {
    expect(findEmails('contact: someone@example.com now')).toEqual(['someone@example.com']);
  });
  it('returns nothing for clean text', () => {
    expect(findEmails('no addresses, just @handle and a.b')).toEqual([]);
  });
});

describe('findBadLinks', () => {
  it('flags href without base', () => {
    expect(findBadLinks('<a href="/blog/">x</a>', '/personal-site/')).toEqual(['href="/blog/"']);
  });
  it('accepts href with base', () => {
    expect(findBadLinks('<a href="/personal-site/blog/">x</a>', '/personal-site/')).toEqual([]);
  });
  it('flags src without base', () => {
    expect(findBadLinks('<img src="/a.png">', '/personal-site/')).toEqual(['src="/a.png"']);
  });
  it('ignores protocol-relative and absolute urls', () => {
    expect(findBadLinks('<a href="//cdn.x/y">a</a><a href="https://x.y/">b</a>', '/personal-site/')).toEqual([]);
  });
  it('accepts everything under base /', () => {
    expect(findBadLinks('<a href="/blog/">x</a>', '/')).toEqual([]);
  });
  it('accepts the base without trailing slash', () => {
    expect(findBadLinks('<a href="/personal-site">x</a>', '/personal-site/')).toEqual([]);
  });
});

describe('findMissing', () => {
  it('lists required files not present', () => {
    expect(findMissing(['index.html'], ['index.html', '404.html'])).toEqual(['404.html']);
  });
});
