import { describe, it, expect } from 'vitest';
import { loadCv, parseCv } from '../src/lib/cv';
import { inlineBold } from '../src/lib/inline';
import raw from '../src/data/cv.yaml?raw';

describe('loadCv', () => {
  const cv = loadCv();
  it('has 4 experience entries', () => {
    expect(cv.experience).toHaveLength(4);
    expect(cv.experience.map((e) => e.company)).toEqual(['New Relic', 'Temedica', 'Klarx', 'Part Time Software developer']);
  });
  it('stacks multiple roles', () => {
    expect(cv.experience[0].roles).toHaveLength(2);
    expect(cv.experience[0].roles[0]).toEqual({ title: 'Senior Software Engineer', start: 'Jul 2024', end: 'Present' });
  });
  it('has no pdf', () => {
    expect(cv.pdf).toBeUndefined();
  });
  it('contains no email address', () => {
    expect(raw).not.toContain('@');
    expect(JSON.stringify(cv)).not.toContain('@');
  });
  it('has all sections', () => {
    expect(cv.skills.length).toBeGreaterThan(0);
    expect(cv.education).toHaveLength(1);
    expect(cv.volunteering).toHaveLength(3);
    expect(cv.languages).toContain('German (B1)');
    expect(cv.hobbies).toContain('Snowboarding');
  });
});

describe('parseCv', () => {
  it('throws a clear error when experience is missing', () => {
    expect(() => parseCv('name: X\n')).toThrow(/experience/);
  });
  it('throws on empty input', () => {
    expect(() => parseCv('')).toThrow(/experience/);
  });
});

describe('inlineBold', () => {
  it('converts **x** to strong', () => {
    expect(inlineBold('Uses **Kotlin** and **Rails**.')).toBe('Uses <strong>Kotlin</strong> and <strong>Rails</strong>.');
  });
  it('escapes html', () => {
    const out = inlineBold('<script>alert(1)</script> **ok** & more');
    expect(out).not.toContain('<script>');
    expect(out).toContain('&lt;script&gt;');
    expect(out).toContain('<strong>ok</strong>');
    expect(out).toContain('&amp;');
  });
  it('leaves unmatched markers alone', () => {
    expect(inlineBold('a ** b')).toBe('a ** b');
  });
});
