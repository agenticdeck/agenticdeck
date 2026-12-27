import React from 'react';
import { Gamepad2, MonitorPlay, Plug, SquareTerminal } from 'lucide-react';
import { formatMcpConnectionCount, mcpStatusTone } from '../utils/topbar-more';
import { RulesetMenuSection, type RulesetMenuSectionProps } from './RulesetPicker';

export interface TopbarMoreMenuProps {
  ruleset?: RulesetMenuSectionProps;
  mcp: {
    connectedCount: number;
    totalCount: number;
    onOpen: () => void;
  };
  devServer?: {
    open: boolean;
    onToggle: () => void;
  };
  /** Only for folders with a project.godot */
  godotCheck?: {
    disabled: boolean;
    onClick: () => void;
  };
  continueTerminal?: {
    disabled: boolean;
    title: string;
    onClick: () => void;
  };
}

/**
 * Uniform icon + label rows shown inside the top-bar ⋯ menu:
 * Ruleset, MCP servers, Dev server, Check game visually and Continue in terminal.
 */
export const TopbarMoreMenu: React.FC<TopbarMoreMenuProps> = ({
  ruleset,
  mcp,
  devServer,
  godotCheck,
  continueTerminal,
}) => {
  const mcpCount = formatMcpConnectionCount(mcp.connectedCount, mcp.totalCount);
  const mcpTone = mcpStatusTone(mcp.connectedCount, mcp.totalCount);

  return (
    <div className="more-menu-list">
      {ruleset && <RulesetMenuSection {...ruleset} />}

      <button
        type="button"
        id="btn-topbar-mcp"
        role="menuitem"
        data-closes-menu
        className="more-menu-row"
        title={`Configure MCP servers (${mcp.connectedCount} of ${mcp.totalCount} connected)`}
        onClick={mcp.onOpen}
      >
        <Plug size={15} className="more-menu-icon" aria-hidden="true" />
        <span className="more-menu-label">MCP servers</span>
        <span className="more-menu-trailing">
          {mcpTone && <span className={`status-dot ${mcpTone}`} aria-hidden="true" />}
          <span className="more-menu-meta">{mcpCount}</span>
        </span>
      </button>

      {devServer && (
        <button
          type="button"
          id="btn-toggle-preview-drawer"
          role="menuitem"
          data-closes-menu
          className={`more-menu-row${devServer.open ? ' active' : ''}`}
          title="Dev server & preview"
          onClick={devServer.onToggle}
        >
          <MonitorPlay size={15} className="more-menu-icon" aria-hidden="true" />
          <span className="more-menu-label">Dev server</span>
          {devServer.open && (
            <span className="more-menu-trailing">
              <span className="more-menu-meta">Open</span>
            </span>
          )}
        </button>
      )}

      {godotCheck && (
        <button
          type="button"
          id="btn-godot-check"
          role="menuitem"
          data-closes-menu
          className="more-menu-row"
          disabled={godotCheck.disabled}
          title={godotCheck.disabled ? 'Wait for the reply to finish' : 'Run the Godot project briefly and have the agent review the frames'}
          onClick={godotCheck.onClick}
        >
          <Gamepad2 size={15} className="more-menu-icon" aria-hidden="true" />
          <span className="more-menu-label">Check game visually</span>
        </button>
      )}

      {continueTerminal && (
        <button
          type="button"
          id="btn-continue-terminal"
          role="menuitem"
          data-closes-menu
          className="more-menu-row"
          disabled={continueTerminal.disabled}
          title={continueTerminal.title}
          onClick={continueTerminal.onClick}
        >
          <SquareTerminal size={15} className="more-menu-icon" aria-hidden="true" />
          <span className="more-menu-label">Continue in terminal</span>
        </button>
      )}
    </div>
  );
};
