# Headless runner

`local_code run-chain` runs one job chain to completion without the app or Electron: for CI, self-hosted
runners and containers. It starts its own daemon on a new temporary data folder, so it never reads or
changes your AgenticDeck data.

```
local_code run-chain <spec.json> [flags]
```

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `--workspace <dir>` | current folder | Folder the jobs work in. |
| `--audit-out <dir>` | not exported | Where the audit bundle is written. Without it the bundle is lost with the data folder. |
| `--sandbox off\|bwrap\|container` | `off` | Sandbox for agent commands. Unavailable sandbox: exit `2`, nothing runs. |
| `--sandbox-network` | off | Allow network inside the sandbox (agent CLIs need it to reach their service). |
| `--allow-auto-all` | off | Permit `auto-all`; it then becomes the default approval mode. |
| `--timeout-min <n>` | `120` | Limit for the whole chain. |
| `--push` | off | Turn on "Always push": each job is committed and pushed to `origin`. Needed for jobs to run in parallel. |
| `--keep-home` | off | Keep the temporary data folder (its path is printed). |

## Spec

```json
{
  "name": "Nightly maintenance",
  "verifyCommand": "npm test",
  "maxVerifyRetries": 1,
  "allowParallel": false,
  "jobs": [
    { "id": "deps", "title": "Update dependencies", "prompt": "Update patch versions of the dependencies." },
    { "id": "notes", "title": "Write notes", "prompt": "Summarise the update in CHANGES.md.", "dependsOn": ["deps"] }
  ]
}
```

Unknown fields are rejected.

| Chain field | Required | Meaning |
|---|---|---|
| `name` | yes | Chain title. |
| `jobs` | yes | One to 50 jobs. |
| `verifyCommand` | no | Shell command run after each job; a failure is sent back to the job to fix. |
| `maxVerifyRetries` | no | `0`–`2` (default `2`). |
| `allowParallel` | no | Run independent jobs at the same time in git worktrees (needs `--push`). |
| `maxParallel` | no | `1`–`6` (default `3`). |

| Job field | Required | Meaning |
|---|---|---|
| `id` | yes | Unique within the spec. |
| `title` | yes | Shown in the output and the audit log. |
| `prompt` | yes | What the agent is asked to do. |
| `dependsOn` | no | Ids of jobs that must finish first. Cycles and unknown ids are rejected. |
| `agent` | no | `lmstudio` (default), `claude-code`, `antigravity` or `codex`. |
| `model` | no | Model name for that agent. |
| `effort` | no | `default`, `none`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `approvalMode` | no | `auto-edit` (default), `ask`, or `auto-all` (needs `--allow-auto-all`). |

## Agents

- `lmstudio`: set `LOCAL_CODE_LM_STUDIO_URL` to an LM Studio server, or another OpenAI-compatible server
  that needs no key. In a container, `localhost` is the container itself.
- `claude-code`, `antigravity`, `codex`: the CLI must be installed and signed in on the machine. The
  runner image contains none of them; add the one you need in an image built on top of it.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Every job is done. |
| `1` | Unexpected error (for example the audit folder can't be written). |
| `2` | Bad flags or spec, missing workspace or sandbox, or the chain was refused. No job ran. |
| `3` | Paused: the verification command still fails. |
| `4` | Paused for another reason: blocked, error, step limit, usage limit, push or merge conflict, sensitive changes, missing `JOB DONE`. The reason is printed. |
| `5` | A job asked for an approval, which nobody can give. It is denied and the chain cancelled. |
| `6` | Timeout. |
| `7` | Interrupted (`SIGINT`, `SIGTERM`). A second signal exits at once with `130`, with no audit bundle. |

The runner never waits for a usage limit to reset and never switches to another agent.

## Audit bundle

`--audit-out` receives, for every exit code where the chain was created (except a forced `130`):

- `audit-<chainId>.json`: `manifest` (version, scope, event count, SHA-256 of the contents), `events` and
  `summaryMarkdown`.
- `audit-<chainId>.md`: the same summary as readable Markdown.

It contains prompt excerpts, commands and file paths. Secrets are redacted on a best-effort basis: treat
the files as internal.

## Safety

- The workspace is trusted only for this run.
- **Treat the spec and the repository as code you run.** `verifyCommand` runs outside the sandbox with the
  runner's environment, including any secrets in it. Don't run specs or repositories from untrusted pull
  requests on a runner that holds secrets.
- Changes to sensitive files (CI workflows, `package.json` scripts, hooks and the like) pause the chain.
- Without `--push`, changes stay uncommitted in the workspace.
- If a failed parallel run still has unmerged work in a worktree, the data folder is kept and its path printed.

## Container image

`docker/Dockerfile.runner` holds Node 22, `git`, `ripgrep`, `bubblewrap` and the runner, and runs as a
non-root user. From the repository root:

```bash
docker build -f docker/Dockerfile.runner -t agenticdeck-runner .
mkdir -p ../audit
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -e LOCAL_CODE_LM_STUDIO_URL=http://my-model-server:1234 \
  -v "$PWD:/workspace" -v "$PWD/../audit:/audit" \
  agenticdeck-runner run-chain chain.json --audit-out /audit
```

- `--user` must own the mounted folder, or git refuses to work in it. With rootless Podman add `--userns keep-id`.
- `--sandbox bwrap` needs user namespaces, which Docker's default seccomp profile blocks: add
  `--security-opt seccomp=unconfined` (which weakens the container's own isolation) or rely on the
  container alone.
- `--sandbox container` needs Docker or Podman inside the runner, which this image doesn't have.
- `--push` needs a git identity and credentials in the mounted repository's configuration.

## GitHub Actions

Set the repository variable `LM_STUDIO_URL` and commit `chain.json`. `AGENTICDECK_REF` is the AgenticDeck
release tag to build from.

```yaml
name: agent-chain
on:
  workflow_dispatch:
permissions:
  contents: read
env:
  AGENTICDECK_REF: vX.Y.Z
jobs:
  run:
    runs-on: self-hosted
    timeout-minutes: 90
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          path: project
          persist-credentials: false
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          repository: agenticdeck/agenticdeck
          ref: ${{ env.AGENTICDECK_REF }}
          path: agenticdeck
          persist-credentials: false
      - name: Build the runner image
        run: docker build -f docker/Dockerfile.runner -t agenticdeck-runner .
        working-directory: agenticdeck
      - name: Run the chain
        env:
          LM_STUDIO_URL: ${{ vars.LM_STUDIO_URL }}
        run: |
          mkdir -p "$RUNNER_TEMP/audit"
          docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
            -e LOCAL_CODE_LM_STUDIO_URL="$LM_STUDIO_URL" \
            -v "$PWD/project:/workspace" -v "$RUNNER_TEMP/audit:/audit" \
            agenticdeck-runner run-chain chain.json --audit-out /audit --timeout-min 75
      - name: Show the audit summary
        if: always()
        run: cat "$RUNNER_TEMP"/audit/*.md >> "$GITHUB_STEP_SUMMARY" || true
      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        if: always()
        with:
          name: audit-bundle
          path: ${{ runner.temp }}/audit
          retention-days: 1
```

Keep `--timeout-min` below `timeout-minutes`, so the runner can still export the audit bundle.
