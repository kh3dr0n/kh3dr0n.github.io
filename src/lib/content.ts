export function readingTime(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words / 200));
}

export function isPublished(entry: { data: { draft?: boolean } }): boolean {
  return !entry.data.draft;
}

export function sortByDateDesc<T extends { data: { date: Date } }>(xs: T[]): T[] {
  return [...xs].sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
}

export function sortChapters<T extends { data: { order: number } }>(xs: T[]): T[] {
  const seen = new Set<number>();
  for (const x of xs) {
    if (seen.has(x.data.order)) throw new Error(`Duplicate chapter order ${x.data.order}`);
    seen.add(x.data.order);
  }
  return [...xs].sort((a, b) => a.data.order - b.data.order);
}

export function neighbors<T>(xs: T[], i: number): { prev?: T; next?: T } {
  return { prev: i > 0 ? xs[i - 1] : undefined, next: i < xs.length - 1 ? xs[i + 1] : undefined };
}

/** Chapter ids look like `<tutorial>/<NN-slug>` (glob loader, extension stripped). */
export function tutorialSlugOf(chapterId: string): string {
  return chapterId.split('/')[0];
}

export function chapterSlugOf(chapterId: string): string {
  const last = chapterId.split('/').pop() ?? chapterId;
  return last.replace(/\.mdx?$/, '');
}
