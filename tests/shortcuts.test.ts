import { describe, it, expect } from 'vitest';
import { shouldHandle } from '../src/scripts/shortcuts';

const base = { ctrlKey: false, metaKey: false, altKey: false };
const body = { tagName: 'BODY' };

describe('shouldHandle', () => {
  it("returns 'b' for 'b' on body", () => {
    expect(shouldHandle({ ...base, key: 'b', target: body })).toBe('b');
  });
  it('handles h, t, c and uppercase keys', () => {
    expect(shouldHandle({ ...base, key: 'h', target: body })).toBe('h');
    expect(shouldHandle({ ...base, key: 't', target: body })).toBe('t');
    expect(shouldHandle({ ...base, key: 'C', target: body })).toBe('c');
  });
  it('returns null when target is an INPUT', () => {
    expect(shouldHandle({ ...base, key: 'b', target: { tagName: 'INPUT' } })).toBeNull();
  });
  it('returns null for TEXTAREA, SELECT and contenteditable targets', () => {
    expect(shouldHandle({ ...base, key: 'b', target: { tagName: 'TEXTAREA' } })).toBeNull();
    expect(shouldHandle({ ...base, key: 'b', target: { tagName: 'SELECT' } })).toBeNull();
    expect(shouldHandle({ ...base, key: 'b', target: { tagName: 'DIV', isContentEditable: true } })).toBeNull();
  });
  it('returns null with modifier keys', () => {
    expect(shouldHandle({ ...base, key: 'b', target: body, metaKey: true })).toBeNull();
    expect(shouldHandle({ ...base, key: 'b', target: body, ctrlKey: true })).toBeNull();
    expect(shouldHandle({ ...base, key: 'b', target: body, altKey: true })).toBeNull();
  });
  it("returns null for 'x'", () => {
    expect(shouldHandle({ ...base, key: 'x', target: body })).toBeNull();
  });
  it('handles a null target', () => {
    expect(shouldHandle({ ...base, key: 'b', target: null })).toBe('b');
  });
});
