import { site } from '../data/site';

export function personJsonLd(siteUrl?: string) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Person',
    name: site.name,
    jobTitle: site.role,
    address: { '@type': 'PostalAddress', addressLocality: 'Munich' },
    sameAs: [site.linkedin, site.github],
    url: siteUrl,
  };
}
