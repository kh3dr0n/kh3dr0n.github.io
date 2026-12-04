import { describe, it, expect } from 'vitest';
import { personJsonLd } from '../src/lib/seo';
import { site } from '../src/data/site';

describe('personJsonLd', () => {
  const ld = personJsonLd('https://example.com/');
  it('is a Person with the site url', () => {
    expect(ld['@type']).toBe('Person');
    expect(ld.url).toBe('https://example.com/');
  });
  it('has both sameAs links', () => {
    expect(ld.sameAs).toEqual([site.linkedin, site.github]);
  });
  it('has no email', () => {
    expect(ld).not.toHaveProperty('email');
    expect(JSON.stringify(ld)).not.toMatch(/@[a-z0-9-]+\.[a-z]/i);
  });
});
