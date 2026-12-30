#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { getLocalCodeHome, isSingleExecutable } from '@local-code/core';
import { DaemonHttpClient, ensureDaemon } from './daemon-client.js';
import { runChainCommand } from './headless-runner.js';
import { startPortableTui } from './portable-tui.js';

function printHelp(): void {
  console.log(`
AgenticDeck – portable local-first agentic coding studio (LM Studio + GitHub PRs)

Usage:
  local_code                    Launch Web UI (portable .exe) or TUI (terminal)
  local_code web [--no-open]    Start daemon + embedded Web UI and open browser
  local_code tui                Launch interactive terminal TUI in current folder
  local_code run-chain <spec.json>
                                Run a job chain headless (CI); see docs/HEADLESS_RUNNER.md
      [--workspace <dir>] [--sandbox off|bwrap|container] [--sandbox-network]
      [--audit-out <dir>] [--allow-auto-all] [--timeout-min <n>] [--push] [--keep-home]
  local_code auth github        Authenticate with GitHub via OAuth Device Flow
  local_code daemon status      Check whether the local_code daemon is running
  local_code daemon start       Run the daemon in the foreground
  local_code --help             Show this help message

Flags:
  --portable                    Store data in ./local_code_data next to executable
  --no-open                     Do not auto-open browser in web mode

Environment:
  LOCAL_CODE_PORT               Daemon port (default: 4111)
  LOCAL_CODE_HOME               Override data directory (SQLite, credentials, worktrees)
  LOCAL_CODE_LM_STUDIO_URL      LM Studio base URL (default: http://localhost:1234)
  LOCAL_CODE_GITHUB_CLIENT_ID   GitHub OAuth App Client ID (Device Flow enabled)
`.trim());
}

function openInBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // Headless or browser unavailable; URL is printed to stdout
  }
}

async function runGitHubAuth(args: string[]): Promise<void> {
  const clientIdIdx = args.indexOf('--client-id');
  const cliClientId = clientIdIdx !== -1 ? args[clientIdIdx + 1] : undefined;
  const tokenIdx = args.indexOf('--token');
  const cliToken = tokenIdx !== -1 ? args[tokenIdx + 1] : undefined;
  const fromGh = args.includes('--from-gh');

  const conn = await ensureDaemon();
  const client = new DaemonHttpClient(conn.baseUrl, conn.authToken);
  try {
    if (cliToken) {
      const res = await client.connectGitHubToken(cliToken);
      console.log(`Connected to GitHub as @${res.user.login}!`);
      return;
    }

    if (fromGh) {
      const res = await client.importGitHubFromGh();
      console.log(`Imported gh CLI login (@${res.user.login})!`);
      return;
    }

    const status = await client.githubStatus();
    if (status.connected && status.user) {
      console.log(`Already connected to GitHub as @${status.user.login}.`);
      return;
    }

    if (!cliClientId && status.ghCliAvailable) {
      const res = await client.importGitHubFromGh();
      console.log(`Connected to GitHub using local gh CLI (@${res.user.login})!`);
      return;
    }

    const device = await client.startGitHubDevice(cliClientId);
    console.log('\nGitHub OAuth Device Flow');
    console.log(`  1. Open: ${device.verificationUri}`);
    console.log(`  2. Enter code: ${device.userCode}\n`);
    console.log('Waiting for authorization...');

    let intervalMs = Math.max(2, device.interval) * 1000;
    const deadline = Date.now() + device.expiresIn * 1000;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, intervalMs));
      const poll = await client.pollGitHubDevice(device.deviceCode, cliClientId);
      if (poll.status === 'authorized') {
        console.log(`Connected to GitHub as @${poll.user.login}!`);
        return;
      }
      if (poll.status === 'pending') {
        if (poll.interval) intervalMs = poll.interval * 1000;
        continue;
      }
      throw new Error(poll.error);
    }
    throw new Error('Device authorization timed out.');
  } finally {
    await conn.embeddedDaemon?.close();
  }
}

async function runWebMode(autoOpen: boolean): Promise<void> {
  const conn = await ensureDaemon();
  console.log('');
  console.log('  AgenticDeck – local-first agentic coding studio');
  console.log(`  Web UI:     ${conn.baseUrl}`);
  console.log(`  Data Dir:   ${getLocalCodeHome()}`);
  console.log('  Tip:        Run "local_code tui" in any repo folder for the terminal TUI.');
  console.log('');

  if (autoOpen) {
    const openUrl = conn.authToken
      ? `${conn.baseUrl}/api/auth/local/bootstrap?token=${encodeURIComponent(conn.authToken)}`
      : conn.baseUrl;
    openInBrowser(openUrl);
  }

  if (conn.embeddedDaemon) {
    console.log('Press Ctrl+C to stop local_code.');
    const shutdown = async () => {
      await conn.embeddedDaemon?.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    await new Promise(() => {});
  }
}

async function runTuiMode(): Promise<void> {
  const conn = await ensureDaemon();
  const client = new DaemonHttpClient(conn.baseUrl, conn.authToken);
  const { workspace } = await client.openWorkspace(process.cwd());
  const { models } = await client.listModels().catch(() => ({ models: [] }));
  const defaultModel =
    models.find((m) => m.state === 'loaded')?.id ?? models[0]?.id ?? null;

  const { sessions } = await client.listSessions(workspace.id);
  const initialSession =
    sessions[0] ??
    (
      await client.createSession({
        workspaceId: workspace.id,
        modelId: defaultModel,
      })
    ).session;

  const cleanup = async () => {
    await conn.embeddedDaemon?.close();
  };

  if (isSingleExecutable() || process.env.LOCAL_CODE_PORTABLE_TUI === '1') {
    await startPortableTui({
      client,
      workspace,
      initialSession,
      initialModel: defaultModel,
      onCleanup: cleanup,
    });
    return;
  }

  // Standard ESM Node mode: load rich Ink React TUI dynamically
  const [{ default: React }, { render }, { LocalCodeTui }] = await Promise.all([
    import('react'),
    import('ink'),
    import('./tui.js'),
  ]);

  const { waitUntilExit } = render(
    React.createElement(LocalCodeTui, {
      client,
      workspace,
      initialSession,
      initialModel: defaultModel,
      onCleanup: cleanup,
    })
  );

  await waitUntilExit();
  await cleanup();
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  if (flags.has('--portable')) {
    process.env.LOCAL_CODE_PORTABLE = '1';
  }
  const positional = argv.filter((a) => !a.startsWith('--'));
  const cmd = positional[0];

  if (flags.has('--help') || argv.includes('-h') || cmd === 'help') {
    printHelp();
    return;
  }

  if (cmd === 'run-chain') {
    const abort = new AbortController();
    const interrupt = () => {
      // A second signal stops at once
      if (abort.signal.aborted) process.exit(130);
      abort.abort();
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    // Exit explicitly: a leftover handle must not keep a CI job waiting
    process.exit(await runChainCommand(argv.filter((a, i) => i !== argv.indexOf(cmd)), abort.signal));
  }

  if (cmd === 'auth' && positional[1] === 'github') {
    await runGitHubAuth(argv.slice(2));
    return;
  }

  if (cmd === 'daemon') {
    const sub = positional[1] ?? 'status';
    if (sub === 'status') {
      const port = Number(process.env.LOCAL_CODE_PORT ?? 4111);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.ok) {
          console.log(`local_code daemon is running at http://127.0.0.1:${port}`);
          return;
        }
      } catch {
        // Not running
      }
      console.log(`local_code daemon is not running on port ${port}.`);
      process.exitCode = 1;
      return;
    }
    if (sub === 'start') {
      await runWebMode(false);
      return;
    }
  }

  if (cmd === 'web') {
    await runWebMode(!flags.has('--no-open'));
    return;
  }

  if (cmd === 'tui' || cmd === 'chat') {
    await runTuiMode();
    return;
  }

  // Default behavior:
  // - Portable standalone .exe / binary: start Web UI + open browser (double-click friendly)
  // - Non-SEA terminal invocation: launch interactive TUI in current directory
  if (isSingleExecutable()) {
    await runWebMode(!flags.has('--no-open'));
  } else {
    await runTuiMode();
  }
}

const isEntryRun = !process.env.LOCAL_CODE_SKIP_AUTO_RUN;
if (isEntryRun) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
