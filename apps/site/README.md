# KYP site

Static page for `kyp.agentposhq.com` (English at `/`, Spanish at `/es`). The two pages are generated:
edit `src/template.html` and `src/strings.json`, run `node build.mjs` (no dependencies) and
commit the output. Vercel serves the folder as is. `app.js` drives the hero demo, which is an
illustration that runs in the browser and sends nothing. Every claim in the "What exists today" table must match the
repository's README before a deploy.
