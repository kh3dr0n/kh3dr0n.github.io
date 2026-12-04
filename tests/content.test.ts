import { describe, it, expect } from 'vitest';
import {
  readingTime, isPublished, sortByDateDesc, sortChapters, neighbors,
  tutorialSlugOf, chapterSlugOf,
} from '../src/lib/content';

describe('readingTime', () => {
  it('450 words -> 3', () => expect(readingTime(Array(450).fill('word').join(' '))).toBe(3));
  it('empty -> 1', () => expect(readingTime('')).toBe(1));
});
describe('isPublished', () => {
  it('draft false', () => expect(isPublished({ data: { draft: true } })).toBe(false));
  it('default true', () => expect(isPublished({ data: {} })).toBe(true));
});
describe('sortByDateDesc', () => {
  it('newest first', () => {
    const xs = [{ data: { date: new Date('2024-01-01') } }, { data: { date: new Date('2025-01-01') } }];
    expect(sortByDateDesc(xs)[0]).toBe(xs[1]);
  });
});
describe('sortChapters', () => {
  const c = (order: number) => ({ data: { order } });
  it('sorts', () => expect(sortChapters([c(3), c(1), c(2)]).map(x => x.data.order)).toEqual([1, 2, 3]));
  it('throws on duplicate', () => expect(() => sortChapters([c(1), c(1)])).toThrow('Duplicate chapter order 1'));
});
describe('neighbors', () => {
  it('first has no prev', () => expect(neighbors([1, 2, 3], 0)).toEqual({ prev: undefined, next: 2 }));
  it('last has no next', () => expect(neighbors([1, 2, 3], 2).next).toBeUndefined());
});
describe('slug helpers', () => {
  it('tutorialSlugOf', () => expect(tutorialSlugOf('kotlin-coroutines/01-why-coroutines')).toBe('kotlin-coroutines'));
  it('chapterSlugOf', () => expect(chapterSlugOf('kotlin-coroutines/01-why-coroutines')).toBe('01-why-coroutines'));
  it('handles .md suffix', () => expect(chapterSlugOf('a/01-x.md')).toBe('01-x'));
});
