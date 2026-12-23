# Custom domain (not set up yet)

There is intentionally **no** `CNAME` file in this folder yet. GitHub Pages serves the site at
https://agenticdeck.github.io/agenticdeck/ until a custom domain is configured.

When you own a domain:

1. Create `docs/CNAME` containing only the domain, e.g. `agenticdeck.dev` (no `https://`, no trailing slash).
2. At your DNS provider, add a `CNAME` record for `www` pointing to `agenticdeck.github.io`,
   and/or `A` records for the apex domain pointing to GitHub Pages' IPs
   (185.199.108.153, 185.199.109.153, 185.199.110.153, 185.199.111.153).
3. In **Settings → Pages**, enter the domain under *Custom domain* and tick **Enforce HTTPS** once the certificate is issued.
4. Update the `canonical`, `og:url`, `og:image` and `twitter:image` URLs in `docs/index.html`.
