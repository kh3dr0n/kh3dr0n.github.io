# Personal site — design

Date: 2026-12-04
Status: draft, awaiting approval

## Intent

A personal website for Marwen Kheder (Senior Software Engineer, Munich) with two audiences:

1. **Recruiters** — should grasp who he is, what he does, and get the CV within ~10 seconds.
2. **Developers** — should find and learn from his technical writing: blog articles and multi-chapter guided tutorials.

## Goals

- Short intro (hero) with avatar, role, one-line pitch, CV link, LinkedIn and GitHub.
- CV as an indexable HTML page. PDF download deferred (see below).
- Blog: Markdown articles with tags, dates, reading time.
- Tutorials: several tutorials, each with ordered chapters, a table of contents, a sidebar, and prev/next navigation.
- Visual style close to claude.dev: terminal/monospace look, ASCII-style headings, bracketed nav labels with keyboard shortcuts (`[H]ome`, `[B]log`, `[T]utorials`, `[C]V`), a single-column list of text post cards, tag filters.
- Pixel-art avatar of Marwen (long dark hair, beard, glasses, maroon tee, jeans), based on the reference image.
- Fully static. Built and deployed automatically when changes merge to `main`.

## Non-goals (for now)

- Comments, newsletter, analytics, search backend.
- A CMS. Content is Markdown and YAML in the repo.
- Dark/light theme switcher (one theme first; may come later).

## Anti-goals

- **No public email address anywhere on the website.** Contact goes through LinkedIn only.
- No heavy client-side JS; pages must work without JavaScript (keyboard shortcuts are an enhancement).
- No lock-in to GitHub Pages: switching to Cloudflare Pages later must be just a hosting change.

## Constraints

- Hosting: GitHub Pages via GitHub Actions on push to `main`. Later may move to Cloudflare Pages.
- The CV source of truth today is a PDF (`Marwen Kheder CV.pdf`, 2 pages).

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| **Astro** (static output, content collections) | Node toolchain; excellent Markdown/MDX, typed collections make ordered tutorial chapters easy; near-zero JS | **Chosen** by Marwen |
| Hugo | Single binary, very fast; Go templates awkward for custom terminal UI and tutorial sidebars | Rejected |
| Next.js static export | Most flexible, but ships React for mostly-text pages | Rejected |

Hosting: GitHub Pages chosen; Cloudflare Pages kept as a future option.

## Design

### Stack

- Astro (latest stable), TypeScript, static output (`dist/`).
- Content collections:
  - `blog` — `src/content/blog/*.md(x)`; frontmatter: `title`, `description`, `date`, `tags[]`, `draft`.
  - `tutorials` — `src/content/tutorials/<tutorial-slug>/index.md` (tutorial metadata: title, description, level, tags) and `src/content/tutorials/<tutorial-slug>/NN-<chapter>.md` (chapter frontmatter: `title`, `order`).
- CV data: `src/data/cv.yaml` (summary, skills, experience, education, volunteering, languages, hobbies, links). **No email field rendered.**
- Plain CSS with custom properties. Monospace font for UI and headings (self-hosted, e.g. JetBrains Mono / IBM Plex Mono); readable body font for long articles.
- Code highlighting via Astro's built-in Shiki.

### Pages

```
/                     hero + latest posts + tutorials list
/cv/                  HTML CV from cv.yaml (PDF button hidden until enabled)
/blog/                all posts, tag filter
/blog/<slug>/         article
/blog/tags/<tag>/     posts by tag
/tutorials/           list of tutorials (chapter count)
/tutorials/<t>/       tutorial landing: description + chapter list
/tutorials/<t>/<ch>/  chapter: sidebar TOC, prev/next
/rss.xml, /sitemap-index.xml, /404
```

Home sketch:

```
[avatar] marwen.dev        [H]ome [B]log [T]utorials [C]V
──────────────────────────────────────────────────────────
> Hi, I'm Marwen.                              [avatar XL]
  Senior Software Engineer · Kotlin/JVM · backend at scale
  [ View CV ]  LinkedIn  GitHub
──────────────────────────────────────────────────────────
LATEST WRITING                 ALL / KOTLIN / DEVOPS / ...
  ▸ Post title ...................... date · 6 min
TUTORIALS
  ▸ Tutorial name — 5 chapters
```

### Avatar

Hand-built SVG pixel grid (`src/assets/avatar.svg`), `shape-rendering: crispEdges`, small in header and large in hero; also used for favicon and default Open Graph image.

### SEO

Per-page `<title>`/description, Open Graph + Twitter card tags, canonical URLs, sitemap, RSS, JSON-LD `Person` on home/CV.

### Deploy

- GitHub Actions workflow `.github/workflows/deploy.yml`: on push to `main` → install → `astro build` → upload `dist/` → deploy to GitHub Pages. PRs run build only (catches broken content before merge).
- `site` and `base` come from environment variables so the same build works for a user-site repo (`kh3dr0n.github.io`, base `/`), a project repo (base `/personal-site/`), a custom domain, or Cloudflare Pages (which just runs `npm run build` and serves `dist/`).

## Deferred: CV PDF download

The current CV PDF contains Marwen's email address, which conflicts with the no-public-email rule. Decision (Marwen): set the PDF aside for now. The `/cv/` page ships HTML-only; the download button is built but hidden behind a config flag (`cv.pdf` unset → no button). When an email-free PDF exists, drop it in `public/` and set the path to enable the button.

## Left to the builder

- Exact color palette and font choice within the terminal aesthetic.
- Pixel-level avatar details.
- Seed content: one sample post and one sample tutorial with 2–3 chapters, so the structure is visible.
- Keyboard-shortcut implementation (small vanilla JS, progressive enhancement).
