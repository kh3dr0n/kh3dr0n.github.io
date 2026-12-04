export type RouteKey = 'h' | 'b' | 't' | 'c';

export interface ShortcutTarget {
  tagName?: string;
  isContentEditable?: boolean;
}

export interface ShortcutEvent {
  key: string;
  target: ShortcutTarget | EventTarget | null;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

export const ROUTES: Record<RouteKey, string> = {
  h: '/',
  b: '/blog/',
  t: '/tutorials/',
  c: '/cv/',
};

const EDITABLE = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/** Pure: returns the route key a keypress maps to, or null if it should be ignored. */
export function shouldHandle(e: ShortcutEvent): RouteKey | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const t = e.target as ShortcutTarget | null;
  if (t && (t.isContentEditable || (t.tagName && EDITABLE.has(t.tagName.toUpperCase())))) {
    return null;
  }
  const k = (e.key ?? '').toLowerCase();
  return k in ROUTES ? (k as RouteKey) : null;
}

/** DOM wiring: navigate on h/b/t/c. `resolve` maps a route path to a base-aware href. */
export function initShortcuts(resolve: (path: string) => string): void {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.repeat) return;
    const key = shouldHandle(e);
    if (!key) return;
    const href = resolve(ROUTES[key]);
    if (href !== location.pathname) location.href = href;
  });
}
