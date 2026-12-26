# Landing page assets

| File | Used for |
|---|---|
| `logo.png` | Top bar, favicon, README |
| `hero.png` | README image: the handover illustration from the page. Retake it when that part changes |

`../og-image.png` (1200×630) is the social preview for OpenGraph/Twitter.

## Screenshots and videos

Each one is a `<figure class="media" data-slot="…">` in `../index.html`: an `<img>` (with `alt`, `width`, `height`, `loading="lazy"`)
or a `<video controls muted loop playsinline preload="none">` (with `width`, `height`, `aria-label` and a `<slot>-poster.jpg`).
They are recorded with demo data. Media must not show personal names, accounts, folder paths or private repositories.

| Slot | Kind | Size | Shot |
|---|---|---|---|
| `hero-video` | Video, 51 s | 1920×1080 | A local model, an agent handover and a job chain, with captions |
| `local-models` | Video, 18 s | 1920×1080 | Picking a local model, which then edits the code |
| `job-chain` | Video, 29 s | 1600×1000 | Two jobs in parallel, then merged |
| `godot` | Screenshot | 1600×1000 | An agent building a scene in Godot |
| `chat` | Screenshot | 1600×1000 | A finished turn with its plan and changed files |
| `review` | Screenshot | 1600×1000 | Accepting and rejecting changes |
| `activity` | Screenshot | 1600×1000 | The activity board with several running chats |
| `phone` | Screenshot | 1600×1000 | The same chat on a phone |
