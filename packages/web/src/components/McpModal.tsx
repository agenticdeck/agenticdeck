import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Globe,
  Loader2,
  Plug,
  Plus,
  Power,
  ShieldAlert,
  Trash2,
  X,
  Gamepad2,
} from 'lucide-react';
import { api } from '../api';
import { confirmDialog, promptDialog } from '../utils/app-dialog';
import {
  cliSandboxMcpNote,
  getHostMcpPreset,
  hostPresetForServer,
  mcpConnectScopeNote,
  type HostMcpPresetId,
} from '../utils/mcp-sandbox';
import type { BlenderMcpSetupStep, McpServerStatus, Session, Workspace } from '../types';

interface McpModalProps {
  servers: McpServerStatus[];
  activeWorkspaceId: string | null;
  activeWorkspace: Workspace | null;
  activeSession: Session | null;
  onServersChanged: (servers: McpServerStatus[]) => void;
  onToggleSessionServer: (serverId: string, enabled: boolean) => Promise<void>;
  onClose: () => void;
}

export const McpModal: React.FC<McpModalProps> = ({
  servers,
  activeWorkspaceId,
  activeWorkspace,
  activeSession,
  onServersChanged,
  onToggleSessionServer,
  onClose,
}) => {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [installingBlender, setInstallingBlender] = useState(false);
  const [blenderSteps, setBlenderSteps] = useState<BlenderMcpSetupStep[] | null>(null);
  const [stepsTitle, setStepsTitle] = useState('Blender MCP Setup Steps');
  const [installingGodot, setInstallingGodot] = useState(false);
  const [installingPlaywright, setInstallingPlaywright] = useState(false);
  const [installingContext7, setInstallingContext7] = useState(false);
  const [showContext7Setup, setShowContext7Setup] = useState(false);
  const [context7ApiKey, setContext7ApiKey] = useState('');
  const [showAddForm, setShowAddForm] = useState(false);
  const [expandedToolsId, setExpandedToolsId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  // Add-server form state
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [url, setUrl] = useState('');
  const [runsOutsideSandbox, setRunsOutsideSandbox] = useState(false);
  const [adding, setAdding] = useState(false);

  const enabledSet = new Set(activeSession?.enabledMcpServers ?? []);
  const mcpCtx = {
    workspaceId: activeWorkspaceId ?? undefined,
    sessionId: activeSession?.id ?? undefined,
  };
  const cliSandboxNote = cliSandboxMcpNote(activeSession?.backend);

  // Claude Code loads its own MCP config: show `claude mcp list` (with health checks) for this chat's folder
  const [cliMcp, setCliMcp] = useState<{ loading: boolean; output: string | null; error: string | null }>({
    loading: false,
    output: null,
    error: null,
  });
  const cliSessionId = activeSession?.backend === 'claude-code' ? activeSession.id : null;
  const loadCliMcp = async () => {
    if (!cliSessionId) return;
    setCliMcp((s) => ({ ...s, loading: true, error: null }));
    try {
      const { output } = await api.getCliMcpServers(cliSessionId);
      setCliMcp({ loading: false, output, error: null });
    } catch (err) {
      setCliMcp({ loading: false, output: null, error: err instanceof Error ? err.message : String(err) });
    }
  };
  const [openingTerminal, setOpeningTerminal] = useState(false);
  const openCliTerminal = async () => {
    if (!cliSessionId) return;
    setOpeningTerminal(true);
    try {
      const { cwd } = await api.openCliTerminal(cliSessionId);
      setNotice({ kind: 'success', text: `Opened a terminal running claude in ${cwd}. Type /mcp there.` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setOpeningTerminal(false);
    }
  };
  useEffect(() => {
    void loadCliMcp();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cliSessionId]);

  const refreshList = async () => {
    const res = await api.listMcpServers(mcpCtx);
    onServersChanged(res.servers);
    return res.servers;
  };

  /**
   * Asks the user before turning on `runsOutsideSandbox` for Godot / Blender / Playwright presets.
   * Never enables the exception silently, including for servers already configured.
   */
  const askHostPresetException = async (
    presetId: HostMcpPresetId,
    server: McpServerStatus | undefined
  ): Promise<{ optedIn: boolean; connected: boolean; toolsCount: number; connectError?: string }> => {
    if (!server || server.config.transport !== 'stdio' || server.config.runsOutsideSandbox) {
      return {
        optedIn: false,
        connected: Boolean(server?.connected),
        toolsCount: server?.tools.length ?? 0,
      };
    }
    const preset = getHostMcpPreset(presetId);
    const ok = await confirmDialog(preset.confirmMessage(server.config.name), {
      confirmLabel: 'Allow outside sandbox',
    });
    if (!ok) {
      return {
        optedIn: false,
        connected: Boolean(server.connected),
        toolsCount: server.tools.length,
      };
    }
    const updated = await api.updateMcpServer(server.config.id, {
      runsOutsideSandbox: true,
      ...mcpCtx,
    });
    onServersChanged(updated.servers);
    try {
      const connRes = await api.connectMcpServer(server.config.id, {
        acceptSchemaChange: true,
        ...mcpCtx,
      });
      await refreshList();
      return {
        optedIn: true,
        connected: connRes.server.connected,
        toolsCount: connRes.server.tools.length,
      };
    } catch (err) {
      await refreshList().catch(() => undefined);
      return {
        optedIn: true,
        connected: false,
        toolsCount: 0,
        connectError: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const handleImportClaude = async () => {
    setImporting(true);
    setNotice(null);
    try {
      const res = await api.importClaudeMcp(activeWorkspaceId, activeSession?.id);
      onServersChanged(res.servers);
      if (res.imported.length === 0) {
        setNotice({
          kind: 'error',
          text: 'No MCP servers found in ~/.claude.json, ~/.claude/settings.json, or workspace .mcp.json.',
        });
      } else {
        setNotice({
          kind: 'success',
          text: `Imported ${res.imported.length} server${res.imported.length === 1 ? '' : 's'}: ${res.imported.join(', ')}`,
        });
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setImporting(false);
    }
  };

  const handleQuickAddGodot = async (godotPath?: string) => {
    setInstallingGodot(true);
    setNotice(null);
    setBlenderSteps(null);
    setStepsTitle('Godot MCP Setup Steps');
    try {
      const res = await api.setupGodotMcp(godotPath, mcpCtx);
      setBlenderSteps(res.steps);
      onServersChanged(res.servers);
      if (activeSession && res.server?.config.id && !enabledSet.has(res.server.config.id)) {
        await onToggleSessionServer(res.server.config.id, true);
      }
      if (!res.godotPath) {
        const entered = await promptDialog('Godot was not found. Paste the full path to your Godot 4 executable:');
        if (entered?.trim()) {
          setInstallingGodot(false);
          return handleQuickAddGodot(entered.trim());
        }
        setNotice({ kind: 'error', text: 'Godot MCP needs the Godot executable. Install Godot 4 and run setup again.' });
      } else {
        const hostChoice = await askHostPresetException('godot', res.server);
        if (hostChoice.connected) {
          setNotice({
            kind: 'success',
            text: `Godot MCP installed, configured across AgenticDeck / Claude / Antigravity / Codex, and connected (${hostChoice.toolsCount} tools ready)!`,
          });
        } else if (hostChoice.connectError) {
          setNotice({ kind: 'error', text: `Godot MCP allowed outside sandbox, but connect failed: ${hostChoice.connectError}` });
        } else {
          setNotice({ kind: 'error', text: 'Godot MCP setup finished with warnings: check the steps below.' });
        }
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setInstallingGodot(false);
    }
  };

  const handleQuickAddPlaywright = async () => {
    setInstallingPlaywright(true);
    setNotice(null);
    setBlenderSteps(null);
    setStepsTitle('Playwright MCP Setup Steps');
    try {
      const res = await api.setupPlaywrightMcp(mcpCtx);
      setBlenderSteps(res.steps);
      onServersChanged(res.servers);
      if (activeSession && res.server?.config.id && !enabledSet.has(res.server.config.id)) {
        await onToggleSessionServer(res.server.config.id, true);
      }
      const hostChoice = await askHostPresetException('playwright', res.server);
      if (hostChoice.connected) {
        setNotice({
          kind: 'success',
          text: `Playwright MCP installed with ${res.browser?.label ?? "Playwright's Chromium"}, configured across AgenticDeck / Claude / Antigravity / Codex, and connected (${hostChoice.toolsCount} tools ready)!`,
        });
      } else if (hostChoice.connectError) {
        setNotice({ kind: 'error', text: `Playwright MCP allowed outside sandbox, but connect failed: ${hostChoice.connectError}` });
      } else {
        setNotice({ kind: 'error', text: 'Playwright MCP setup finished with warnings: check the steps below.' });
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setInstallingPlaywright(false);
    }
  };

  const handleQuickAddContext7 = async () => {
    setInstallingContext7(true);
    setNotice(null);
    setBlenderSteps(null);
    setStepsTitle('Context7 Docs MCP Setup Steps');
    try {
      const apiKey = context7ApiKey.trim();
      const res = await api.setupContext7Mcp({
        ...(apiKey ? { apiKey } : {}),
        ...mcpCtx,
      });
      setBlenderSteps(res.steps);
      onServersChanged(res.servers);
      if (activeSession && res.server?.config.id && !enabledSet.has(res.server.config.id)) {
        await onToggleSessionServer(res.server.config.id, true);
      }
      if (!res.connectError && res.server?.connected) {
        setNotice({
          kind: 'success',
          text: `Context7 Docs MCP configured across AgenticDeck / Claude / Antigravity / Codex and connected (${res.server.tools.length} tools ready)!`,
        });
      } else if (res.ok) {
        setNotice({
          kind: 'success',
          text: 'Context7 Docs MCP configured! Check the setup steps below for connection details.',
        });
      } else {
        setNotice({
          kind: 'error',
          text: 'Context7 Docs MCP setup finished with warnings — check the steps below.',
        });
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setInstallingContext7(false);
    }
  };

  const handleQuickAddBlender = async () => {
    setStepsTitle('Blender MCP Setup Steps');
    setInstallingBlender(true);
    setNotice(null);
    setBlenderSteps(null);
    try {
      const res = await api.setupBlenderMcp(mcpCtx);
      setBlenderSteps(res.steps);
      onServersChanged(res.servers);
      if (activeSession && res.server?.config.id && !enabledSet.has(res.server.config.id)) {
        await onToggleSessionServer(res.server.config.id, true);
      }
      const hostChoice = await askHostPresetException('blender', res.server);
      if (hostChoice.connected) {
        setNotice({
          kind: 'success',
          text: `Blender MCP installed, configured across AgenticDeck / Claude / Antigravity / Codex, and connected (${hostChoice.toolsCount} tools ready)!`,
        });
      } else if (res.ok) {
        setNotice({
          kind: 'success',
          text: 'Blender MCP installed & configured! Enable "Interface: Blender MCP" in Blender Preferences and click Start MCP Server in the N sidebar.',
        });
      } else {
        setNotice({
          kind: 'error',
          text: 'Blender MCP setup completed with warnings — check the step list below.',
        });
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setInstallingBlender(false);
    }
  };

  const handleAddCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setAdding(true);
    setNotice(null);
    try {
      const parsedArgs = argsText
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const res = await api.saveMcpServer({
        name: name.trim(),
        transport,
        command: transport === 'stdio' ? command.trim() : undefined,
        args: transport === 'stdio' ? parsedArgs : undefined,
        url: transport === 'http' ? url.trim() : undefined,
        runsOutsideSandbox: transport === 'stdio' ? runsOutsideSandbox : false,
        autoConnect: true,
        ...mcpCtx,
      });
      await refreshList();
      if (activeSession && res.server.config.id) {
        await onToggleSessionServer(res.server.config.id, true);
      }
      setName('');
      setCommand('');
      setArgsText('');
      setUrl('');
      setRunsOutsideSandbox(false);
      setShowAddForm(false);
      if (res.error) {
        setNotice({ kind: 'error', text: `Saved ${res.server.config.name}, but connect failed: ${res.error}` });
      } else {
        setNotice({
          kind: 'success',
          text: `Connected ${res.server.config.name} (${res.server.tools.length} tools).`,
        });
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setAdding(false);
    }
  };

  const handleConnectToggle = async (server: McpServerStatus) => {
    const id = server.config.id;
    setBusyId(id);
    setNotice(null);
    try {
      if (server.connected) {
        await api.disconnectMcpServer(id, mcpCtx);
      } else {
        const res = await api.connectMcpServer(id, mcpCtx);
        setNotice(
          res.server.schemaChanged
            ? {
                kind: 'error',
                text: `Connected ${res.server.config.name}, but its tool definitions changed since last accepted. Review and accept the updated tools below.`,
              }
            : {
                kind: 'success',
                text: `Connected ${res.server.config.name} (${res.server.tools.length} tools ready).`,
              }
        );
      }
      await refreshList();
    } catch (err) {
      await refreshList().catch(() => undefined);
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleRunsOutsideSandbox = async (server: McpServerStatus, nextValue: boolean) => {
    const id = server.config.id;
    setBusyId(id);
    setNotice(null);
    try {
      const res = await api.updateMcpServer(id, {
        runsOutsideSandbox: nextValue,
        ...mcpCtx,
      });
      onServersChanged(res.servers);
      setNotice({
        kind: 'success',
        text: nextValue
          ? `"${server.config.name}" is now allowed to run outside the sandbox (any open connection was closed).`
          : `"${server.config.name}" will now run inside sandboxed folders (any open connection was closed).`,
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  };

  const handleAllowPresetOutsideSandbox = async (server: McpServerStatus, presetId: HostMcpPresetId) => {
    const id = server.config.id;
    setBusyId(id);
    setNotice(null);
    try {
      const result = await askHostPresetException(presetId, server);
      if (result.optedIn) {
        setNotice(
          result.connected
            ? {
                kind: 'success',
                text: `"${server.config.name}" now runs outside the sandbox and connected (${result.toolsCount} tools ready).`,
              }
            : result.connectError
              ? {
                  kind: 'error',
                  text: `"${server.config.name}" now runs outside the sandbox, but connect failed: ${result.connectError}`,
                }
              : {
                  kind: 'success',
                  text: `"${server.config.name}" is now allowed to run outside the sandbox.`,
                }
        );
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  };

  const handleAcceptSchema = async (server: McpServerStatus) => {
    const id = server.config.id;
    setBusyId(id);
    setNotice(null);
    try {
      await api.acceptMcpServerSchema(id, mcpCtx);
      await refreshList();
      setNotice({
        kind: 'success',
        text: `Accepted updated tool schema for ${server.config.name}.`,
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleForChat = async (server: McpServerStatus) => {
    if (!activeSession) return;
    const id = server.config.id;
    const nextEnabled = !enabledSet.has(id);
    setBusyId(id);
    setNotice(null);
    try {
      await onToggleSessionServer(id, nextEnabled);
      if (nextEnabled && !server.connected) {
        try {
          await api.connectMcpServer(id, mcpCtx);
        } catch (err) {
          setNotice({
            kind: 'error',
            text: `Enabled for chat, but connection failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        await refreshList();
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (server: McpServerStatus) => {
    const id = server.config.id;
    setBusyId(id);
    setNotice(null);
    try {
      if (activeSession && enabledSet.has(id)) {
        await onToggleSessionServer(id, false);
      }
      await api.deleteMcpServer(id);
      await refreshList();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  };

  const hasGodotAlready = servers.some((s) => s.config.name.toLowerCase() === 'godot');
  const hasPlaywrightAlready = servers.some((s) => s.config.name.toLowerCase() === 'playwright');
  const hasContext7Already = servers.some(
    (s) =>
      s.config.name.toLowerCase() === 'context7' ||
      (s.config.url ?? '').includes('mcp.context7.com')
  );
  const hasBlenderAlready = servers.some(
    (s) =>
      s.config.name.toLowerCase().includes('blender') ||
      (s.config.args ?? []).some((a) => a.includes('blender-mcp'))
  );

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-header-title">
            <Plug size={16} />
            <h3>MCP Servers &amp; Tools</h3>
          </div>
          <button type="button" className="btn-icon" title="Close" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-content mcp-modal-body">
          {notice && <div className={`toast-banner ${notice.kind}`}>{notice.text}</div>}

          <p className="field-help">
            Connect local MCP servers (such as <strong>Blender MCP</strong>) so your local LM Studio
            models can inspect scenes, run Blender Python scripts, and view rendered viewport screenshots
            inline. Toggle servers per chat to keep 32B prompts lean.
          </p>

          <div className="panel-block panel-block-compact mcp-sandbox-info">
            <span className="field-help">{mcpConnectScopeNote(activeWorkspace)}</span>
            <span className="field-help">
              HTTP servers are never wrapped in a sandbox. MCP servers started by an agent CLI (Claude Code,
              Antigravity, Codex) run inside that CLI&apos;s own sandbox, so the{' '}
              <strong>Runs outside the sandbox</strong> switch below only applies to stdio servers started by
              AgenticDeck and can&apos;t free CLI-started servers.
            </span>
          </div>

          {activeSession?.backend === 'claude-code' && (
            <div className="panel-block panel-block-compact">
              <span className="field-help">
                This chat uses <strong>Claude Code CLI</strong>, which loads its own MCP servers (from{' '}
                <code>~/.claude.json</code>, <code>.mcp.json</code> and your claude.ai connectors). AgenticDeck runs
                it in print mode, where Claude Code's interactive <code>/mcp</code> menu can't open, so use a
                terminal to turn its servers on or off. {cliSandboxNote}
              </span>
              <div className="row-wrap-8 mt-2">
                <button
                  type="button"
                  id="btn-open-cli-terminal"
                  className="btn btn-primary btn-sm"
                  disabled={openingTerminal}
                  onClick={() => void openCliTerminal()}
                  title="Opens a terminal window in this chat's folder running claude; type /mcp there"
                >
                  {openingTerminal ? <Loader2 size={12} className="spin" /> : null}
                  Open Claude Code's /mcp in a terminal
                </button>
                <span className="field-help">
                  Type <code>/mcp</code> in the window. Changes apply from this chat's next turn. To turn off all
                  claude.ai connectors, set <code>ENABLE_CLAUDEAI_MCP_SERVERS=false</code>.
                </span>
              </div>
              <div className="cli-mcp-list">
                <div className="row-gap-8 mt-2">
                  <strong className="cli-mcp-heading">Servers Claude Code sees in this folder (read-only)</strong>
                  <button
                    type="button"
                    id="btn-refresh-cli-mcp"
                    className="btn btn-secondary btn-sm"
                    disabled={cliMcp.loading}
                    onClick={() => void loadCliMcp()}
                  >
                    {cliMcp.loading ? <Loader2 size={12} className="spin" /> : null}
                    {cliMcp.loading ? 'Checking…' : 'Check again'}
                  </button>
                </div>
                {cliMcp.error ? (
                  <div className="field-help field-help-error">{cliMcp.error}</div>
                ) : cliMcp.output ? (
                  <pre className="cli-mcp-output">{cliMcp.output}</pre>
                ) : null}
              </div>
            </div>
          )}

          {(activeSession?.backend === 'antigravity' || activeSession?.backend === 'codex') && cliSandboxNote && (
            <div className="panel-block panel-block-compact">
              <span className="field-help">{cliSandboxNote}</span>
            </div>
          )}

          {/* Quick action bar */}
          <div className="mcp-action-bar">
            <button
              type="button"
              id="btn-add-blender-mcp"
              className="btn btn-primary"
              disabled={installingBlender || importing}
              onClick={() => void handleQuickAddBlender()}
              title="Automatically installs uv/uvx, copies the Blender MCP addon into Blender, and registers Blender MCP in AgenticDeck, Claude Code, Antigravity, Codex and Gemini"
            >
              {installingBlender ? (
                <Loader2 size={13} className="streaming-pulse" />
              ) : (
                <Box size={13} />
              )}
              {installingBlender
                ? 'Installing Blender MCP...'
                : hasBlenderAlready
                  ? 'Re-run Blender MCP Setup'
                  : 'Quick Setup Blender MCP (Auto-Install)'}
            </button>

            <button
              type="button"
              id="btn-add-godot-mcp"
              className="btn btn-primary"
              disabled={installingGodot || installingBlender || importing}
              onClick={() => void handleQuickAddGodot()}
              title="Finds Godot 4, installs the Godot MCP server (with its own Node.js if needed) and registers it in AgenticDeck, Claude Code, Antigravity, Codex and Gemini"
            >
              {installingGodot ? <Loader2 size={13} className="streaming-pulse" /> : <Gamepad2 size={13} />}
              {installingGodot ? 'Installing Godot MCP...' : hasGodotAlready ? 'Re-run Godot MCP Setup' : 'Quick Setup Godot MCP'}
            </button>

            <button
              type="button"
              id="btn-add-playwright-mcp"
              className="btn btn-primary"
              disabled={installingPlaywright || installingGodot || installingBlender || installingContext7 || importing}
              onClick={() => void handleQuickAddPlaywright()}
              title="Installs the official Playwright MCP server for browser testing (uses Edge, Chrome or Chromium if installed, else downloads its own) and registers it in AgenticDeck, Claude Code, Antigravity, Codex and Gemini"
            >
              {installingPlaywright ? <Loader2 size={13} className="streaming-pulse" /> : <Globe size={13} />}
              {installingPlaywright
                ? 'Installing Playwright MCP...'
                : hasPlaywrightAlready
                  ? 'Re-run Browser Testing Setup'
                  : 'Quick Setup Browser Testing (Playwright)'}
            </button>

            <button
              type="button"
              id="btn-add-context7-mcp"
              className="btn btn-primary"
              disabled={installingContext7 || installingPlaywright || installingGodot || installingBlender || importing}
              onClick={() => setShowContext7Setup((v) => !v)}
              title="Connects the remote Context7 Docs MCP (https://mcp.context7.com/mcp) for up-to-date library docs without an account"
            >
              {installingContext7 ? <Loader2 size={13} className="streaming-pulse" /> : <Globe size={13} />}
              {installingContext7
                ? 'Connecting Context7...'
                : hasContext7Already
                  ? 'Re-run Context7 Docs MCP'
                  : 'Quick Setup Context7 Docs MCP'}
            </button>

            <button
              type="button"
              id="btn-import-claude-mcp"
              className="btn btn-secondary"
              disabled={importing || installingBlender}
              onClick={() => void handleImportClaude()}
            >
              {importing ? <Loader2 size={13} className="streaming-pulse" /> : <Download size={13} />}
              {importing ? 'Scanning...' : 'Import from Claude Code'}
            </button>

            <button
              type="button"
              id="btn-toggle-add-mcp"
              className="btn btn-secondary"
              disabled={installingBlender}
              onClick={() => setShowAddForm((v) => !v)}
            >
              <Plus size={13} />
              Custom Server
            </button>
          </div>

          {showContext7Setup && (
            <div className="panel-block">
              <div className="panel-block-title">
                <span>Context7 Docs MCP</span>
                <button
                  type="button"
                  className="btn-icon btn-icon-xs"
                  onClick={() => setShowContext7Setup(false)}
                  title="Close Context7 setup"
                  aria-label="Close Context7 setup"
                >
                  <X size={12} />
                </button>
              </div>
              <p className="field-help">
                Fetches up-to-date library documentation online from{' '}
                <code>https://mcp.context7.com/mcp</code>. Works without an account; add an optional API key
                below for higher rate limits.
              </p>
              <div className="field-group">
                <label htmlFor="context7-api-key">API key (optional)</label>
                <input
                  id="context7-api-key"
                  type="password"
                  className="input-control"
                  placeholder="Optional Context7 API key for higher rate limits"
                  value={context7ApiKey}
                  onChange={(e) => setContext7ApiKey(e.target.value)}
                />
              </div>
              <div className="row-end-8">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowContext7Setup(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  id="btn-connect-context7-mcp"
                  className="btn btn-primary btn-sm"
                  disabled={installingContext7}
                  onClick={() => void handleQuickAddContext7()}
                >
                  {installingContext7 ? <Loader2 size={12} className="streaming-pulse" /> : <Globe size={12} />}
                  {installingContext7 ? 'Connecting…' : hasContext7Already ? 'Update & Connect' : 'Connect Context7'}
                </button>
              </div>
            </div>
          )}

          {installingBlender && (
            <div className="panel-block">
              <div className="setup-running-row">
                <Loader2 size={14} className="streaming-pulse tone-amber" />
                <span>
                  Running automated setup: installing <code>uv/uvx</code>, downloading &amp; copying{' '}
                  <code>blender_mcp.py</code> to Blender, and configuring Claude Code, Antigravity, Codex &amp;{' '}
                  <code>AgenticDeck</code>...
                </span>
              </div>
            </div>
          )}

          {blenderSteps && blenderSteps.length > 0 && (
            <div className="panel-block">
              <div className="panel-block-title">
                <span>{stepsTitle}</span>
                <button
                  type="button"
                  className="btn-icon btn-icon-xs"
                  onClick={() => setBlenderSteps(null)}
                  title="Dismiss checklist"
                  aria-label="Dismiss checklist"
                >
                  <X size={12} />
                </button>
              </div>
              <div className="setup-steps-list">
                {blenderSteps.map((step) => (
                  <div key={step.id} className="setup-step-row">
                    {step.status === 'ok' ? (
                      <CheckCircle2 size={14} className="setup-step-icon tone-emerald" />
                    ) : (
                      <AlertTriangle
                        size={14}
                        className={`setup-step-icon ${step.status === 'error' ? 'tone-coral' : 'tone-amber'}`}
                      />
                    )}
                    <div className="flex-1">
                      <div className="setup-step-title">{step.label}</div>
                      <div className="field-help break-word">
                        {step.detail}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Add custom MCP server form */}
          {showAddForm && (
            <form className="panel-block" onSubmit={(e) => void handleAddCustom(e)}>
              <div className="panel-block-title">
                <span>Add Custom MCP Server</span>
                <div className="segmented">
                  <button
                    type="button"
                    className={transport === 'stdio' ? 'active' : ''}
                    onClick={() => setTransport('stdio')}
                  >
                    stdio (local)
                  </button>
                  <button
                    type="button"
                    className={transport === 'http' ? 'active' : ''}
                    onClick={() => {
                      setTransport('http');
                      setRunsOutsideSandbox(false);
                    }}
                  >
                    HTTP
                  </button>
                </div>
              </div>

              <div className="field-group">
                <label htmlFor="mcp-name">Server Name</label>
                <input
                  id="mcp-name"
                  className="input-control"
                  placeholder="blender"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>

              {transport === 'stdio' ? (
                <>
                  <div className="mcp-form-row">
                    <div className="field-group flex-1">
                      <label htmlFor="mcp-cmd">Command</label>
                      <input
                        id="mcp-cmd"
                        className="input-control"
                        placeholder="uvx"
                        value={command}
                        onChange={(e) => setCommand(e.target.value)}
                        required
                      />
                    </div>
                    <div className="field-group flex-2">
                      <label htmlFor="mcp-args">Arguments (space-separated)</label>
                      <input
                        id="mcp-args"
                        className="input-control"
                        placeholder="blender-mcp"
                        value={argsText}
                        onChange={(e) => setArgsText(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="field-group">
                    <label className="mcp-sandbox-switch-label" htmlFor="mcp-runs-outside-sandbox">
                      <input
                        id="mcp-runs-outside-sandbox"
                        type="checkbox"
                        checked={runsOutsideSandbox}
                        onChange={(e) => setRunsOutsideSandbox(e.target.checked)}
                      />
                      Runs outside the sandbox
                    </label>
                    <span className="field-help">
                      Off by default. Turn on only if this server needs direct host access (such as Godot,
                      Blender, or a desktop browser). Changing the command or arguments turns it off again.
                    </span>
                  </div>
                </>
              ) : (
                <div className="field-group">
                  <label htmlFor="mcp-url">Server URL</label>
                  <input
                    id="mcp-url"
                    className="input-control"
                    placeholder="http://localhost:8000/mcp"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    required
                  />
                  <span className="field-help">
                    HTTP servers connect over the network and are not wrapped in a folder sandbox.
                  </span>
                </div>
              )}

              <div className="row-end-8">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setShowAddForm(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={adding}>
                  {adding ? 'Connecting...' : 'Save & Connect'}
                </button>
              </div>
            </form>
          )}

          {/* Configured servers list */}
          {servers.length === 0 ? (
            <div className="panel-block panel-block-empty">
              <span className="panel-empty-title">
                No MCP servers configured yet.
              </span>
              <span className="field-help">
                Click <strong>Import from Claude Code</strong> to pull in your Steam Deck Blender MCP
                config automatically, or use <strong>Quick Add Blender MCP</strong>.
              </span>
            </div>
          ) : (
            <div className="mcp-server-list">
              {servers.map((srv) => {
                const isBusy = busyId === srv.config.id;
                const isEnabledInChat = enabledSet.has(srv.config.id);
                const toolsExpanded = expandedToolsId === srv.config.id;
                const hostPreset = hostPresetForServer(srv.config);
                const runsOutside = srv.config.transport === 'stdio' && Boolean(srv.config.runsOutsideSandbox);
                const endpointLabel =
                  srv.config.transport === 'stdio'
                    ? `${srv.config.command ?? ''} ${(srv.config.args ?? []).join(' ')}`.trim()
                    : srv.config.url ?? '';

                return (
                  <div key={srv.config.id} className="mcp-server-card">
                    <div className="mcp-server-top">
                      <div className="mcp-server-info">
                        <div className="mcp-server-title-row">
                          <span
                            className={`status-dot ${
                              srv.connected ? 'online' : srv.error ? 'error' : ''
                            }`}
                          />
                          <span className="mcp-server-name">{srv.config.name}</span>
                          <span className="badge">{srv.config.transport}</span>
                          {runsOutside && (
                            <span
                              className="badge amber mcp-outside-badge"
                              title="Runs on the host outside any folder's OS sandbox (applies only to AgenticDeck-started servers, not agent CLIs)"
                            >
                              <ShieldAlert size={11} />
                              Outside sandbox
                            </span>
                          )}
                          {!runsOutside &&
                            srv.config.transport === 'stdio' &&
                            srv.sandboxMode &&
                            srv.sandboxMode !== 'off' && (
                              <span
                                className="badge"
                                title="Runs inside this folder's OS sandbox"
                              >
                                Sandboxed ({srv.sandboxMode})
                              </span>
                            )}
                          {srv.connected && (
                            <span className="badge emerald">{srv.tools.length} tools</span>
                          )}
                          {srv.schemaChanged && (
                            <span
                              className="badge"
                              title="This server's tool definitions changed since they were last accepted."
                            >
                              Schema changed
                            </span>
                          )}
                        </div>
                        <div className="mcp-server-cmd" title={endpointLabel}>
                          {endpointLabel}
                        </div>
                        {srv.schemaChanged && (
                          <div className="mcp-server-error">
                            Tool definitions changed since last accepted. Review the discovered tools before
                            continuing.{' '}
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              disabled={isBusy}
                              onClick={() => void handleAcceptSchema(srv)}
                            >
                              Accept updated tools
                            </button>
                          </div>
                        )}
                        {srv.error && <div className="mcp-server-error">{srv.error}</div>}
                      </div>

                      <div className="mcp-server-actions">
                        {activeSession && (
                          <button
                            type="button"
                            className={`mcp-chat-toggle${isEnabledInChat ? ' active' : ''}`}
                            disabled={isBusy}
                            onClick={() => void handleToggleForChat(srv)}
                            title="Enable or disable this MCP server's tools in the current chat"
                          >
                            {isEnabledInChat ? 'Active in chat' : 'Enable in chat'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={isBusy}
                          onClick={() => void handleConnectToggle(srv)}
                          title={srv.connected ? 'Disconnect MCP server' : 'Connect MCP server'}
                        >
                          {isBusy ? (
                            <Loader2 size={12} className="streaming-pulse" />
                          ) : (
                            <Power size={12} />
                          )}
                          {srv.connected ? 'Disconnect' : 'Connect'}
                        </button>
                        <button
                          type="button"
                          className="btn-icon"
                          disabled={isBusy}
                          onClick={() => void handleDelete(srv)}
                          title="Remove MCP server"
                          aria-label="Remove MCP server"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>

                    {srv.config.transport === 'stdio' && (
                      <div className="mcp-sandbox-switch-row">
                        <label className="mcp-sandbox-switch-label">
                          <input
                            type="checkbox"
                            checked={runsOutside}
                            disabled={isBusy}
                            onChange={(e) =>
                              void handleToggleRunsOutsideSandbox(srv, e.target.checked)
                            }
                          />
                          Runs outside the sandbox
                        </label>
                        <span className="field-help">
                          Applies to AgenticDeck-started servers only (can&apos;t free CLI-started
                          servers). Changing command or args turns it off.
                        </span>
                      </div>
                    )}
                    {hostPreset && !runsOutside && (
                      <div className="mcp-preset-host-hint">
                        <span className="field-help">{hostPreset.reason}</span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={isBusy}
                          onClick={() => void handleAllowPresetOutsideSandbox(srv, hostPreset.id)}
                        >
                          Allow outside sandbox
                        </button>
                      </div>
                    )}

                    {srv.tools.length > 0 && (
                      <div className="mcp-tools-section">
                        <button
                          type="button"
                          className="mcp-tools-toggle"
                          onClick={() =>
                            setExpandedToolsId(toolsExpanded ? null : srv.config.id)
                          }
                        >
                          {toolsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          <span>
                            {toolsExpanded ? 'Hide' : 'Show'} {srv.tools.length} discovered tools
                          </span>
                        </button>
                        {toolsExpanded && (
                          <div className="mcp-tool-chips">
                            {srv.tools.map((t) => (
                              <span
                                key={t.qualifiedName}
                                className="mcp-tool-chip"
                                title={t.description || t.name}
                              >
                                {t.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
