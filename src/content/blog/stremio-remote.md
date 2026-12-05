---
title: "Stremio Remote: when laziness meets optimism and Claude"
description: Typing show names with a TV remote is painful, so I built a small homelab service that opens them on the TV from my phone.
date: 2026-12-05
tags: [homelab, side-project, ai]
draft: false
---

Searching for a new series in Stremio with the TV remote is annoying. You move a cursor letter by letter across an on-screen keyboard, fix the typo you made three letters ago, and then scroll through results trying to find the one you actually meant. My phone has a real keyboard and is always in my hand anyway.

I also have a homelab, which means I can run anything I want locally. So instead of accepting the remote, I decided to make my life easier: a small tool I can use from my phone or laptop that opens a show or a movie on the TV in one tap. I built it with Claude, and it's called [Stremio Remote](https://github.com/kh3dr0n/stremio-remote).

## What it does

You open a web page on your phone, type a title, and results show up as you type, with posters, the year, and IMDb scores (Rotten Tomatoes too, if you give it an OMDb key). Tap a result, and the TV wakes up and jumps straight to that title's page in Stremio, where you pick the season and episode with the remote as usual.

There's no app to install. You can add the page to your phone's home screen and it opens full screen like an app. A small status dot tells you whether the TV is reachable.

## How it works

```text
 phone / laptop
       │ HTTP
       ▼
 Stremio Remote ──▶ Cinemeta
 (Docker, homelab)  (search)
       │
       │ ADB over Wi-Fi
       ▼
 Fire TV: Stremio opens
 the title
```

The service is a small Python app (FastAPI) running in Docker on the homelab. It has two jobs.

**Search.** It asks [Cinemeta](https://v3-cinemeta.strem.io), Stremio's own catalog, for series and movies matching what you typed, and mixes the two lists so the best match of each kind is near the top. Because it's Stremio's catalog, every result has the same IMDb ID Stremio uses, and no account or API key is needed.

**Open.** The Fire TV is an Android device, and Android devices can be controlled over the network with ADB (Android Debug Bridge) once developer mode is on. When you tap a result, the server wakes the screen and sends Stremio a deep link to that title:

```sh
adb shell am start -a android.intent.action.VIEW \
  -d "stremio:///detail/series/tt0903747"
```

That's the whole trick. Stremio already knows how to handle `stremio://` links; the service only needs to deliver one to the TV.

The first time it connects, the TV asks you to allow debugging from the server. You accept once, and the key is kept in a Docker volume so it won't ask again.

Because it's a plain HTTP API, the same "open on TV" call works from scripts, Home Assistant or phone shortcuts:

```sh
curl -X POST http://<server-ip>:8080/api/open \
  -H 'Content-Type: application/json' \
  -d '{"id": "tt0903747", "type": "series"}'
```

## Try it

It runs anywhere Docker does, including a Raspberry Pi. You need a Fire TV (or another Android TV) with Stremio installed and ADB debugging turned on. The setup steps, the Docker Compose file and the API are in the README:

**[github.com/kh3dr0n/stremio-remote](https://github.com/kh3dr0n/stremio-remote)**
