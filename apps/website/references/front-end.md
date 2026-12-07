# Front end

- Motion: the OS reduced-motion setting is honoured. `src/styles/global.css` shows every CSS animation and transition in its final state; JavaScript or SMIL motion (the home page's hub packets, the How it works loop, the globe) checks `prefers-reduced-motion` itself. Home animations also pause while their section is off screen.
- Security headers for production live in `public/_headers` (the `/*` block). Its Content-Security-Policy lists every outside host the site loads from (YouTube, PostHog at `ph.minekube.com`, GitHub, fly.io flag images, Algolia, Cloudflare's insights): an external script, image, frame or fetch target needs its host there, or the browser blocks it.
- The hero video's ambient light is a blurred copy of its YouTube thumbnail. Do not use storyboard frames: their URLs are signed and expire.
- The light and dark control is `src/components/ThemeSwitch.astro`, which replaces Starlight's `ThemeSelect` and writes the same `starlight-theme` key.
- Search is Algolia DocSearch, loaded on first use by `src/components/Search.astro`; there is no local index. Algolia's crawler reads the live production site, configured by `algolia-crawler.config.js`, which is applied by hand in the Algolia Crawler dashboard (README.md, "Deployment").
