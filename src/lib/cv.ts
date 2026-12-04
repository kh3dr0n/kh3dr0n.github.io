import { parse } from 'yaml';
import raw from '../data/cv.yaml?raw';

export interface Role { title: string; start: string; end: string }
export interface Experience {
  company: string;
  location: string;
  roles: Role[];
  summary?: string;
  bullets: string[];
}
export interface Education { school: string; location: string; start: string; end: string; degree: string }
export interface Volunteering {
  org: string;
  location: string;
  start: string;
  end: string;
  description?: string;
  items?: string[];
}
export interface Cv {
  name: string;
  title: string;
  location: string;
  summary: string;
  links: { linkedin: string; github: string };
  pdf?: string;
  skills: { label: string; items: string[] }[];
  experience: Experience[];
  education: Education[];
  volunteering: Volunteering[];
  languages: string[];
  hobbies: string[];
}

export function parseCv(text: string): Cv {
  const data = parse(text) as Partial<Cv> | null;
  if (!data || !Array.isArray(data.experience) || data.experience.length === 0) {
    throw new Error('cv.yaml: missing or empty "experience" list');
  }
  return data as Cv;
}

export function loadCv(): Cv {
  return parseCv(raw);
}
