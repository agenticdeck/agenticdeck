# Media rig

Runs a clean AgenticDeck with mock data and records screenshots and videos for the landing page.
Slots and sizes: `docs/assets/README.md`. Linux only (`flock`, `/proc`); needs `ffmpeg`, `ffprobe` and `git`.

## Commands

| Command | Does |
|---|---|
| `node scripts/media/run.mjs --setup` | Once: installs Playwright and Chromium in `~/.cache/agenticdeck-media/` |
| `pnpm build` | Before recording, after any app change: the rig uses the built daemon and web UI |
| `node scripts/media/run.mjs <scene>` | Records a scene into `~/.cache/agenticdeck-media/out/<scene>/` |
| `node scripts/media/run.mjs` | Lists the scenes |
| `node scripts/media/edit-hero.mjs` | Cuts the hero video from the masters into `out/hero-video/` |
| `pnpm vitest run scripts/media` | Tests isolation, privacy check, scripts and the hero edit |

Options: `--keep` leaves the run folder in `/tmp` for debugging; `--no-wait` gives up at once if another scene is
recording (otherwise it waits up to 15 minutes).

Screenshots are recompressed without loss. Landing page stills: `chat`, `review`, `activity` and `phone` (the chat of
`lib/streak-chat.mjs`; `phone` puts it in a device frame).

Other scenes: `smoke` (one PNG and one MP4), `job-chain` (video: a reply becomes a chain with two parallel jobs) and
`git-check` (no media: Always push and a parallel job chain with all three stand-in agents against the local origin).

Feature clips (1920×1080, one story in `story/fuel-bar.mjs`, so they cut together): `local-models` (pick a local model,
streamed answer with file edits) and `handover` (the same chat moves to Claude Code). Each also writes a high-quality
master, `~/.cache/agenticdeck-media/masters/<name>.mp4`, for editing.

## Hero video

`edit-hero.mjs` joins `local-models`, `handover` and `job-chain-wide` (the job chain at 1920×1080, recorded only for this)
with captions above the picture, and fails above 8 MB. The cuts and captions are the `SHOTS` list: after recording a clip
again, check its times. Captions use Inter, or Noto Sans if it isn't installed.

## What a run does

1. Takes the lock (`record.lock`), so only one scene records at a time.
2. Creates `/tmp/agenticdeck-media-*` with its own `HOME`, `LOCAL_CODE_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and git
   identity. Child processes get a fixed list of variables, nothing from yours. The port is free and never 4111.
3. Creates the fictional game `star-courier` from `project/`, with a local bare repo as `origin`.
4. Starts this checkout's daemon and a local model server; `claude` and `codex` stand-ins come first on `PATH`.
5. Runs the scene, checks privacy, and copies the files to the output folder only if everything passed.
6. Stops the processes marked as its own, and fails if one survives. The daemon also ends if the rig is killed.

On a failure the daemon log is kept as `out/<scene>-daemon.log`.

## Writing a scene

`scenes/<name>.mjs` exports the agents' script and the actions on screen:

```js
export default {
  speed: 1.5, // streaming pace, also per turn
  projectFiles: { 'docs/plan.md': '# Plan\n' }, // optional, added to the first commit
  localModel: 'model-name', // optional; or localModels: ['…', '…'] (first = default); also codexModels: ['…']
  agents: {
    claude: [{ match: 'text in the prompt', limits: [0.3, 0.4], steps: [{ say: 'Looking.' }, { run: 'npm test' }, { say: 'Done.' }] }],
    codex: [],
    local: [],
  },
  async run({ app, openPage, log }) {
    const workspace = await app.openProject({ autoPush: true });
    const chat = await app.createChat(workspace, { title: 'Tests', backend: 'claude-code' });
    const { page, pointer, screenshot, record } = await openPage({ width: 1600, height: 1000, zoom: 1.25 });
    await pointer.show(true);
    await record('clip', async () => {
      await pointer.type('#chat-composer', 'text in the prompt');
      await page.keyboard.press('Enter');
      await app.waitForIdle(chat);
    });
    await screenshot('still');
  },
};
```

- **Steps** (`stand-ins/script.mjs`): `think`, `say`, `wait`, `plan` + `done`, `read`, `write` + `content`,
  `edit` + `find` / `replace`, `run` (really runs unless `output` is given). Files really change. A turn ends with `say`.
- `ask: true` on a tool step asks for approval (Claude, chat in `ask` mode). `limits` are the 5-hour and weekly usage.
- Each turn is used once. Use `match` when chats or jobs run at the same time. A job's last `say` ends with `\n\nJOB DONE`.
- Backends: `claude-code`, `codex`, `lmstudio` (the local model). `app.api(method, route, body)` reaches the daemon.
- `waitForIdle` ends before Always push does; use `waitForPush(turnId)` when the push matters.
- **Pages:** captures are exactly `width`×`height`; `zoom` enlarges the interface. Other Playwright context options
  (`isMobile`, `hasTouch`) pass through.
- **Pointer:** `show`, `move`, `click`, `type` (`cps` = characters per second). Hide it before a screenshot.
- **Video:** `record(name, action, { fps, posterAt, tail, master })` writes an H.264 yuv420p MP4 and `<name>-poster.jpg`;
  `master: true` also keeps a high-quality copy in `~/.cache/agenticdeck-media/masters/<name>.mp4`.
  The action gets `{ speedUp }`: `await speedUp(4, () => …)` plays a wait four times faster.

## Privacy check

Every screenshot, and the page about four times a second while recording, is searched for the real username, home path, hostname
and git identity (tooltips and field values too), and for the run folder's path. A hit fails the scene and nothing is
copied. `allowRunPath: true` on a scene permits the temp path only. It reads text, not images: look at the result too.
The stand-ins report relative file paths, where the real CLIs send full ones, so tool cards show no folder path.

Voice input is out of scope: the rig has no microphone or speech engine.

## Godot scene

`node scripts/media/run.mjs godot` writes `out/godot/godot.png` (1600×1000). The agent is scripted; the project in
`godot/` and the frame in the chat are real. Needs a display (a Godot window shows for about a second) and Godot 4:
`GODOT_PATH`, Steam, Flatpak, `PATH`, or an official Linux build unpacked into `~/.cache/agenticdeck-media/godot/<version>/`.

`lib/godot.mjs` puts a `godot` command in the run folder with its own config, data and cache folders (the Flatpak also
gets no network and sees only the run folder). The shot leaves out the Git drawer's folder row, which would print the
temporary path, and the chat's jump buttons.
