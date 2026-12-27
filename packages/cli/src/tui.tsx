import React, { useEffect, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import type {
  AgentEvent,
  ApprovalMode,
  ApprovalRequest,
  CheckpointInfo,
  ContextUsage,
  PlanItem,
  Session,
  StoredMessage,
  Workspace,
} from '@local-code/core';
import type { DaemonHttpClient } from './daemon-client.js';

interface TuiProps {
  client: DaemonHttpClient;
  workspace: Workspace;
  initialSession: Session;
  initialModel: string | null;
  onCleanup?: () => Promise<void>;
}

export const LocalCodeTui: React.FC<TuiProps> = ({
  client,
  workspace,
  initialSession,
  initialModel,
  onCleanup,
}) => {
  const { exit } = useApp();
  const [session, setSession] = useState<Session>(initialSession);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  const [plan, setPlan] = useState<PlanItem[]>(initialSession.plan ?? []);
  const [running, setRunning] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [streamingThinking, setStreamingThinking] = useState('');
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [statusLine, setStatusLine] = useState<string>(
    'Type a prompt or /help for commands. Ctrl+C to abort/exit.'
  );
  const [input, setInput] = useState('');

  // Load initial messages & subscribe to WS stream
  useEffect(() => {
    let active = true;
    void client.getMessages(session.id).then((data) => {
      if (!active) return;
      setMessages(data.messages);
      setCheckpoints(data.checkpoints);
      setPlan(data.session.plan ?? []);
      setRunning(data.running);
    });

    const closeWs = client.connectEvents(session.id, (evt: AgentEvent) => {
      switch (evt.type) {
        case 'turn_start':
          setRunning(true);
          setStreamingText('');
          setStreamingThinking('');
          setMessages((prev) =>
            prev.some((m) => m.id === evt.userMessage.id) ? prev : [...prev, evt.userMessage]
          );
          break;
        case 'thinking_delta':
          setStreamingThinking((p) => p + evt.delta);
          break;
        case 'text_delta':
          setStreamingText((p) => p + evt.delta);
          break;
        case 'assistant_message':
          setStreamingText('');
          setStreamingThinking('');
          setMessages((prev) =>
            prev.some((m) => m.id === evt.message.id) ? prev : [...prev, evt.message]
          );
          break;
        case 'tool_call_start':
          setActiveTool(evt.toolCall.name);
          break;
        case 'tool_approval_required':
          setApproval(evt.request);
          break;
        case 'tool_approval_resolved':
          setApproval(null);
          break;
        case 'tool_result':
          setActiveTool(null);
          setMessages((prev) =>
            prev.some((m) => m.id === evt.message.id) ? prev : [...prev, evt.message]
          );
          break;
        case 'plan_updated':
          setPlan(evt.plan);
          break;
        case 'context_usage':
          setContextUsage(evt.usage);
          break;
        case 'checkpoint_created':
          setCheckpoints((prev) => [evt.checkpoint, ...prev]);
          break;
        case 'turn_complete':
          setRunning(false);
          setActiveTool(null);
          setApproval(null);
          setStreamingText('');
          setStreamingThinking('');
          break;
        case 'turn_error':
          setRunning(false);
          setActiveTool(null);
          setApproval(null);
          setStatusLine(`Error: ${evt.error}`);
          break;
      }
    });

    return () => {
      active = false;
      closeWs();
    };
  }, [client, session.id]);

  const handleSlashCommand = async (raw: string) => {
    const parts = raw.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts.slice(1).join(' ');

    if (cmd === '/exit' || cmd === '/quit') {
      await onCleanup?.();
      exit();
      return;
    }

    if (cmd === '/help') {
      setStatusLine(
        'Commands: /new | /worktree [branch] | /mode <ask|auto-edit|auto-all> | /model <id> | /undo | /status | /exit'
      );
      return;
    }

    if (cmd === '/new') {
      const { session: next } = await client.createSession({
        workspaceId: workspace.id,
        modelId: session.modelId ?? initialModel,
        approvalMode: session.approvalMode,
      });
      setSession(next);
      setMessages([]);
      setCheckpoints([]);
      setPlan([]);
      setStatusLine(`Started new session (${next.id}).`);
      return;
    }

    if (cmd === '/worktree') {
      const { session: next } = await client.createSession({
        workspaceId: workspace.id,
        modelId: session.modelId ?? initialModel,
        approvalMode: session.approvalMode,
        isolatedWorktree: true,
        branchName: arg || undefined,
      });
      setSession(next);
      setMessages([]);
      setCheckpoints([]);
      setPlan([]);
      setStatusLine(`Created isolated worktree session on branch ${next.worktreeBranch}.`);
      return;
    }

    if (cmd === '/mode') {
      if (arg === 'ask' || arg === 'auto-edit' || arg === 'auto-all') {
        const { session: updated } = await client.updateSession(session.id, {
          approvalMode: arg as ApprovalMode,
        });
        setSession(updated);
        setStatusLine(`Approval mode set to ${arg}.`);
      } else {
        setStatusLine('Usage: /mode ask | auto-edit | auto-all');
      }
      return;
    }

    if (cmd === '/model') {
      if (!arg) {
        const { models } = await client.listModels();
        setStatusLine(
          models.length > 0
            ? `Models: ${models.map((m) => m.id).join(', ')}`
            : 'No models found in LM Studio.'
        );
        return;
      }
      const { session: updated } = await client.updateSession(session.id, { modelId: arg });
      setSession(updated);
      setStatusLine(`Model switched to ${arg}.`);
      return;
    }

    if (cmd === '/undo') {
      const latest = checkpoints[0];
      if (!latest) {
        setStatusLine('No git checkpoints recorded in this session yet.');
        return;
      }
      const res = await client.restoreCheckpoint(session.id, latest.id);
      setStatusLine(`Restored checkpoint (${res.restoredFiles} restored, ${res.removedFiles} removed).`);
      return;
    }

    if (cmd === '/status') {
      const { status } = await client.gitStatus(workspace.id);
      setStatusLine(
        status.isRepo
          ? `Branch: ${status.branch ?? 'HEAD'} · ${status.clean ? 'clean' : `${status.files.length} changed files`}`
          : 'Not a git repository.'
      );
      return;
    }

    setStatusLine(`Unknown command "${cmd}". Type /help.`);
  };

  useInput((ch, key) => {
    if (key.ctrl && ch === 'c') {
      if (running) {
        void client.abortTurn(session.id);
        setStatusLine('Aborting active turn...');
      } else {
        void onCleanup?.().finally(() => exit());
      }
      return;
    }

    // Approval hotkeys take priority when an approval prompt is active
    if (approval) {
      const lower = ch.toLowerCase();
      if (lower === 'y') {
        void client.resolveApproval(session.id, approval.approvalId, { approved: true });
      } else if (lower === 'e') {
        void client.resolveApproval(session.id, approval.approvalId, {
          approved: true,
          upgradeMode: 'auto-edit',
        });
        setSession((s) => ({ ...s, approvalMode: 'auto-edit' }));
      } else if (lower === 'n') {
        void client.resolveApproval(session.id, approval.approvalId, { approved: false });
      }
      return;
    }

    if (running) return;

    if (key.return) {
      const trimmed = input.trim();
      setInput('');
      if (!trimmed) return;
      if (trimmed.startsWith('/')) {
        void handleSlashCommand(trimmed).catch((err) =>
          setStatusLine(`Error: ${err instanceof Error ? err.message : String(err)}`)
        );
      } else {
        setStatusLine('Running...');
        void client.sendTurn(session.id, trimmed, session.modelId ?? initialModel ?? undefined).catch((err) => {
          setStatusLine(`Error: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      return;
    }

    if (key.backspace || key.delete) {
      setInput((prev) => prev.slice(0, -1));
      return;
    }

    if (!key.ctrl && !key.meta && ch) {
      setInput((prev) => prev + ch);
    }
  });

  const visibleMessages = messages.slice(-12);

  return (
    <Box flexDirection="column" paddingX={1} paddingY={0}>
      {/* Header */}
      <Box borderStyle="round" borderColor="gray" paddingX={1} justifyContent="space-between">
        <Text bold>
          local_code · {workspace.name}
          {session.worktreeBranch ? ` [wt:${session.worktreeBranch}]` : ''}
        </Text>
        <Text color="gray">
          model: {session.modelId ?? initialModel ?? 'auto'} · mode: {session.approvalMode}
          {contextUsage
            ? ` · ctx: ${Math.round(contextUsage.ratio * 100)}%`
            : ''}
        </Text>
      </Box>

      {/* Plan */}
      {plan.length > 0 && (
        <Box marginTop={1} flexDirection="column">
          <Text bold color="yellow">
            Plan ({plan.filter((p) => p.status === 'completed').length}/{plan.length}):
          </Text>
          {plan.map((item) => (
            <Text key={item.id} color={item.status === 'completed' ? 'green' : 'white'}>
              {' '}
              [{item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '~' : ' '}] {item.title}
            </Text>
          ))}
        </Box>
      )}

      {/* Messages */}
      <Box marginTop={1} flexDirection="column" gap={1}>
        {visibleMessages.map((m) => (
          <Box key={m.id} flexDirection="column">
            {m.role === 'user' ? (
              <Text bold color="cyan">
                &gt; {m.content}
              </Text>
            ) : m.role === 'tool' ? (
              <Text color={m.isError ? 'red' : 'green'}>
                [{m.toolName ?? 'tool'}] {m.filePath ?? ''} {m.isError ? 'ERROR' : 'ok'}
              </Text>
            ) : (
              <Box flexDirection="column">
                {m.thinking && (
                  <Text dimColor>[thought {m.thinking.length} chars]</Text>
                )}
                {m.content && <Text>{m.content}</Text>}
              </Box>
            )}
          </Box>
        ))}

        {/* Live streaming */}
        {running && (
          <Box flexDirection="column">
            {streamingThinking && (
              <Text dimColor>Thinking: {streamingThinking.slice(-180)}</Text>
            )}
            {streamingText && <Text>{streamingText}</Text>}
            {activeTool && !approval && <Text color="yellow">Running tool: {activeTool}...</Text>}
          </Box>
        )}

        {/* Approval Prompt */}
        {approval && (
          <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column">
            <Text bold color="yellow">
              Approval Required ({approval.riskLevel}): {approval.description}
            </Text>
            <Text dimColor>{JSON.stringify(approval.toolCall.arguments)}</Text>
            <Text bold>
              Press [y] Approve · [e] Approve &amp; Auto-Edit · [n] Reject
            </Text>
          </Box>
        )}
      </Box>

      {/* Prompt Input */}
      <Box marginTop={1} borderStyle="single" borderColor={running ? 'yellow' : 'gray'} paddingX={1}>
        <Text color={running ? 'yellow' : 'green'} bold>
          {running ? '… ' : '❯ '}
        </Text>
        <Text>{input}</Text>
      </Box>

      <Text dimColor>{statusLine}</Text>
    </Box>
  );
};
