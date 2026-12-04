const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape HTML, then turn **x** into <strong>x</strong>. Safe for set:html. */
export function inlineBold(s: string): string {
  const escaped = s.replace(/[&<>"']/g, (c) => ESCAPES[c]);
  return escaped.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
}
