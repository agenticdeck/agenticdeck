# Landing page assets

| File | Used for |
|---|---|
| `logo.png` | Top bar, favicon, README |
| `hero.png` | README image: the handover illustration from the page. Retake it when that part changes |

`../og-image.png` (1200×630) is the social preview for OpenGraph/Twitter.

## Media still to record

Each slot is a `<figure class="media" data-slot="…">` in `../index.html`. Empty slots (and `#gallery` while all its slots are empty) carry `hidden` so visitors don't see unfinished placeholder boxes. When adding real media, remove `hidden` and replace `.media-frame` with an
`<img>` (with `alt`, `width`, `height`, `loading="lazy"`) or a
`<video controls muted loop playsinline preload="none" poster="…">`.
Media must not show personal names, accounts, folder paths or private repositories.

| Slot | Kind | Size | Shot |
|---|---|---|---|
| `hero-video` | Video, 30–60 s | 1920×1080 | Native local models, agent handover and voice-to-code in one workflow |
| `deck-voice` | Photo | 1600×1000 | AgenticDeck on a Steam Deck, voice input recording |
| `job-chain` | Video, 15–30 s | 1600×1000 | Two jobs in parallel, then merged |
| `godot` | Screenshot | 1600×1000 | An agent building a scene in Godot |
| `chat` | Screenshot | 1600×1000 | A finished turn with its plan and changed files |
| `review` | Screenshot | 1600×1000 | Accepting and rejecting changes |
| `activity` | Screenshot | 1600×1000 | The activity board with several running chats |
| `phone` | Screenshot | 1600×1000 | The same chat on a phone |
