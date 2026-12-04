import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { getCollection } from 'astro:content';
import { isPublished, sortByDateDesc } from '../lib/content';
import { url } from '../lib/url';
import { site } from '../data/site';

export async function GET(context: APIContext) {
  const posts = sortByDateDesc((await getCollection('blog')).filter(isPublished));
  return rss({
    title: `${site.name} | marwen.dev`,
    description: site.pitch,
    site: new URL(import.meta.env.BASE_URL, context.site),
    items: posts.map((p) => ({
      title: p.data.title,
      description: p.data.description,
      pubDate: p.data.date,
      link: url(`/blog/${p.id}/`),
    })),
  });
}
