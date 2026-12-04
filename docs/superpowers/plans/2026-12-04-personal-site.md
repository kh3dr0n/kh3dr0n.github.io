# Personal Site Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A static Astro site (intro, HTML CV, blog, multi-chapter tutorials) in a claude.dev-like terminal style, deployed to GitHub Pages on every merge to `main`.

**Architecture:** Astro static output. Content lives in Markdown content collections (`blog`, `tutorials`) and a YAML CV data file. Pure helpers (chapter ordering, reading time, URL building) live in `src/lib/` and are unit-tested with Vitest; page-level guarantees (routes exist, no email leaks) are checked by a post-build script over `dist/`.

**Tech Stack:** Node 24, Astro 7.4.x, `@astrojs/rss` 4.x, `@astrojs/sitemap` 3.x, Vitest 5.x, `yaml` parser, Shiki (built into Astro), GitHub Actions + GitHub Pages.

**Spec:** `docs/superpowers/specs/2026-12-04-personal-site-design.md`

## Global Constraints

- No email address may appear in any built file. Contact = LinkedIn `https://www.linkedin.com/in/khedermarwen` (and GitHub `https://github.com/kh3dr0n`).
- Pages must work without JavaScript; keyboard shortcuts are progressive enhancement only.
- `site` and `base` come from env vars `SITE_URL` (default `https://kh3dr0n.github.io`) and `BASE_PATH` (default `/`). All internal links go through `url()` helper so base path works.
- Build output is plain `dist/`; nothing GitHub-Pages-specific inside the site code (Cloudflare Pages must work by running `npm run build`).
- CV PDF button renders only when `cv.yaml` has a `pdf` field; it is unset initially.
- Nav labels: `[H]ome`, `[B]log`, `[T]utorials`, `[C]V`; shortcuts h/b/t/c.

## Review Focus

1. Email leak via CV data or future content — post-build check greps all of `dist/` for an email regex (Task 7).
2. Project-repo base path (`BASE_PATH=/personal-site/`) — links must not 404; build check runs with a non-root base (Task 7).
3. Tutorial chapters out of filename order or with duplicate `order` — `sortChapters` throws on duplicates, sorts by `order` (Task 3).
4. Draft posts leaking into lists/RSS — `isPublished` filter used everywhere posts are listed (Task 3).
5. Keyboard shortcuts firing while typing in an input — handler ignores events from input/textarea/contenteditable and with modifier keys (Task 2).

---

### Task 1: Scaffold Astro project, tooling, git

**Files:**
- Create: `package.json`, `astro.config.mjs`, `tsconfig.json`, `.gitignore`, `vitest.config.ts`, `src/lib/url.ts`, `tests/url.test.ts`, `README.md`

**Interfaces:**
- Produces: `url(path: string): string` — joins `import.meta.env.BASE_URL` with `path`, single slashes, keeps trailing slash for directory routes.
- Produces: npm scripts `dev`, `build`, `preview`, `test` (vitest run), `check:dist` (Task 7).

- [ ] `git init -b main`; create Astro project manually (no template prompts): deps `astro@^7.4`, `@astrojs/rss`, `@astrojs/sitemap`, `yaml`; dev deps `vitest`, `typescript`.
- [ ] `astro.config.mjs`: `site: process.env.SITE_URL ?? 'https://kh3dr0n.github.io'`, `base: process.env.BASE_PATH ?? '/'`, `trailingSlash: 'always'`, sitemap integration, Shiki theme matching dark terminal palette.
- [ ] Failing test `tests/url.test.ts`: `url('/blog/')` with base `/` → `/blog/`; with base `/personal-site/` → `/personal-site/blog/`; `url('')` → base. Make `url` take an optional `base` param for testability: `url(path: string, base = import.meta.env.BASE_URL)`.
- [ ] Implement, `npm test` → PASS. `npm run build` on an empty `src/pages/index.astro` → succeeds.
- [ ] Commit `chore: scaffold Astro site`.

### Task 2: Layout, theme, nav, avatar

**Files:**
- Create: `src/styles/global.css`, `src/layouts/Base.astro`, `src/components/Header.astro`, `src/components/Footer.astro`, `src/components/Avatar.astro`, `src/assets/avatar.svg`, `public/favicon.svg`, `src/scripts/shortcuts.ts`, `tests/shortcuts.test.ts`

**Interfaces:**
- Produces: `<Base title description ogImage? >` layout with `<slot/>`, sets title, meta description, canonical, Open Graph/Twitter tags.
- Produces: `<Avatar size="sm"|"lg" />`.
- Produces: `shouldHandle(e: {key, target, ctrlKey, metaKey, altKey}): string | null` — returns route key (`'h'|'b'|'t'|'c'`) or null.

- [ ] Theme: dark terminal background, warm off-white text, single accent; monospace (self-hosted JetBrains Mono woff2 in `public/fonts/`) for UI/headings, system sans for article body. ASCII-style section headings (`TITLE` + `=====` rule via CSS).
- [ ] Avatar SVG: pixel grid on ~32×40 cells, `shape-rendering="crispEdges"`, matching reference (long dark-brown hair, beard, glasses, maroon tee with yellow/white pixel dots, blue jeans, white/brown shoes). Favicon = head crop.
- [ ] Failing tests for `shouldHandle`: `'b'` on body → `'b'`; `'b'` with target INPUT → null; with `metaKey` → null; `'x'` → null.
- [ ] Implement; script attached in `Base.astro` navigates to `url(...)` targets. `npm test` PASS.
- [ ] Commit `feat: base layout, terminal theme, avatar`.

### Task 3: Content collections + helpers

**Files:**
- Create: `src/content.config.ts`, `src/lib/content.ts`, `tests/content.test.ts`, `src/content/blog/hello-world.md`, `src/content/tutorials/kotlin-coroutines/index.md`, `src/content/tutorials/kotlin-coroutines/01-why-coroutines.md`, `.../02-suspend-functions.md`, `.../03-structured-concurrency.md`

**Interfaces:**
- Produces collections (glob loader): `blog` {title, description, date: Date, tags: string[], draft: boolean=false}; `tutorials` {title, description, level?: 'beginner'|'intermediate'|'advanced', tags: string[]} from `index.md`; `chapters` {title, order: number} from `NN-*.md` (tutorial slug = parent folder).
- Produces in `src/lib/content.ts`:
  - `readingTime(text: string): number` — minutes, 200 wpm, min 1.
  - `isPublished(entry: {data: {draft?: boolean}}): boolean`
  - `sortByDateDesc<T extends {data:{date: Date}}>(xs: T[]): T[]`
  - `sortChapters<T extends {data:{order:number}}>(xs: T[]): T[]` — throws `Error('Duplicate chapter order N')` on duplicate.
  - `neighbors<T>(xs: T[], i: number): {prev?: T, next?: T}`

- [ ] Failing tests: readingTime of 450 words → 3, of "" → 1; sortChapters([3,1,2]) → [1,2,3]; duplicate → throws; neighbors at 0 → no prev; isPublished draft → false.
- [ ] Implement; PASS.
- [ ] Seed content: one blog post, one tutorial with 3 short chapters (real but brief Kotlin coroutine content).
- [ ] Commit `feat: content collections and helpers`.

### Task 4: Home + blog pages + RSS

**Files:**
- Create: `src/pages/index.astro`, `src/pages/blog/index.astro`, `src/pages/blog/[slug].astro`, `src/pages/blog/tags/[tag].astro`, `src/pages/rss.xml.ts`, `src/components/PostList.astro`, `src/components/TagFilter.astro`, `src/data/site.ts`

**Interfaces:**
- Consumes: Task 2 layout/avatar, Task 3 helpers.
- Produces: `site.ts` exports `{ name: 'Marwen Kheder', role: 'Senior Software Engineer', pitch, linkedin, github }`.

- [ ] Home per spec sketch: hero (`> Hi, I'm Marwen.`, role, pitch, [View CV], LinkedIn, GitHub, large avatar), LATEST WRITING (5 newest published), TUTORIALS list with chapter counts. JSON-LD `Person` (no email).
- [ ] Blog index with tag filter links (`/blog/tags/<tag>/`), post page with date, reading time, tags.
- [ ] RSS of published posts.
- [ ] `npm run build` succeeds; `npm run preview` and spot-check pages.
- [ ] Commit `feat: home, blog, RSS`.

### Task 5: Tutorials pages

**Files:**
- Create: `src/pages/tutorials/index.astro`, `src/pages/tutorials/[tutorial]/index.astro`, `src/pages/tutorials/[tutorial]/[chapter].astro`, `src/components/ChapterSidebar.astro`, `src/components/PrevNext.astro`

- [ ] Tutorials index: each tutorial, description, level, chapter count.
- [ ] Tutorial landing: description + numbered chapter list (sortChapters).
- [ ] Chapter page: sidebar TOC with current chapter highlighted, content, prev/next (neighbors); last chapter's next = back to tutorial landing.
- [ ] Build; spot-check in preview.
- [ ] Commit `feat: guided tutorials`.

### Task 6: CV page

**Files:**
- Create: `src/data/cv.yaml`, `src/lib/cv.ts`, `tests/cv.test.ts`, `src/pages/cv.astro`

**Interfaces:**
- Produces: `loadCv(): Cv` parsing `cv.yaml`; `Cv` type {name, title, location, summary, links{linkedin, github}, pdf?: string, skills: {label, items: string[]}[], experience: {company, location, roles: {title, start, end}[], summary?, bullets: string[]}[], education[], volunteering[], languages: string[], hobbies: string[]}.

- [ ] Transcribe the CV PDF content into `cv.yaml` faithfully (all roles New Relic, Temedica, Klarx, part-time Tunis; education; volunteering; languages; hobbies). **Omit email.** No `pdf` field.
- [ ] Failing tests: loaded CV has 4 experience entries; serialized YAML contains no `@`; `pdf` is undefined.
- [ ] Implement `loadCv`; PASS.
- [ ] `cv.astro`: terminal-styled sections (SUMMARY, SKILLS, EXPERIENCE, EDUCATION, VOLUNTEERING, OTHER), print stylesheet; download button only if `cv.pdf`.
- [ ] Commit `feat: HTML CV page`.

### Task 7: 404, post-build checks, deploy workflow

**Files:**
- Create: `src/pages/404.astro`, `scripts/check-dist.mjs`, `.github/workflows/deploy.yml`

- [ ] `check-dist.mjs`: fails (exit 1) if any file in `dist/` matches `/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i` (ignore `.woff2`/images); fails if any of `index.html`, `cv/index.html`, `blog/index.html`, `tutorials/index.html`, `rss.xml`, `404.html` is missing; fails if any internal `href="/..."` in HTML does not start with the configured base.
- [ ] Run `BASE_PATH=/personal-site/ npm run build && npm run check:dist` → PASS; and with default base → PASS.
- [ ] Workflow: on `pull_request` → `npm ci && npm test && npm run build && npm run check:dist`; on `push` to `main` → same, then `actions/upload-pages-artifact` + `actions/deploy-pages`, permissions `pages: write, id-token: write`. `BASE_PATH` from repo variable (default `/`).
- [ ] README: local dev, adding a post, adding a tutorial/chapter, enabling the CV PDF, switching to Cloudflare Pages (build `npm run build`, output `dist`, set `SITE_URL`).
- [ ] Commit `ci: build checks and GitHub Pages deploy`.

### Task 8: Final verification

- [ ] `npm test`, `npm run build`, `npm run check:dist` all pass.
- [ ] Preview in browser: home, CV, blog post, tutorial chapter; keyboard shortcuts; no-JS nav works; mobile width.
