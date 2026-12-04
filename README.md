# personal-site

Static Astro site: blog, tutorials, CV.

## Local development

```
npm install
npm run dev      # dev server
npm test         # unit tests
npm run build    # build into dist/
npm run check:dist   # post-build checks (run after build)
```

## Writing a post

Create `src/content/blog/<slug>.md`:

```md
---
title: My post
description: One-line summary.
date: 2026-12-04
tags: [kotlin, android]
draft: false
---

Content here.
```

Set `draft: true` to keep it out of the build.

## Adding a tutorial and chapters

```
src/content/tutorials/<tutorial-slug>/
  index.md          # tutorial overview
  01-first-chapter.md
  02-second-chapter.md
```

`index.md`:

```md
---
title: Tutorial title
description: What it covers.
level: beginner   # beginner | intermediate | advanced (optional)
tags: [kotlin]
---
```

Each chapter (`NN-name.md`) needs:

```md
---
title: Chapter title
order: 1
---
```

## Enabling the CV PDF download

1. Export a PDF of the CV that contains no email address (the post-build check fails on emails in text files).
2. Put it in `public/`, for example `public/cv.pdf`.
3. In `src/data/cv.yaml` set `pdf: /cv.pdf`.

The download button on `/cv/` appears once `pdf` is set.

## Deploying to GitHub Pages

1. In the repository go to Settings, Pages, Source: GitHub Actions.
2. Nothing else is required: the workflow reads the base path and origin from `actions/configure-pages`. Optionally, under Settings, Secrets and variables, Actions, Variables, set overrides (for example for a custom domain):
   - `BASE_PATH`: `/` or `/<repo>/`.
   - `SITE_URL`: the public origin, for example `https://kh3dr0n.github.io`.
3. Push to `main`. The workflow (`.github/workflows/deploy.yml`) runs tests, builds, runs the checks and deploys. Pull requests run the same steps without deploying.

## Switching to Cloudflare Pages

- Build command: `npm run build`
- Output directory: `dist`
- Environment variables: `SITE_URL` (your Cloudflare domain), `BASE_PATH=/`
