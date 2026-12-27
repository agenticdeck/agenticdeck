import React, { useState } from 'react';
import { Copy, Plus, RotateCcw, Star, Trash2 } from 'lucide-react';
import type { RulesetPreset } from '../types';
import { BUILTIN_RULESET_ID, builtinRuleset, isBuiltinRulesetEdited } from '../utils/rulesets';
import { LearnMore } from './LearnMore';

interface RulesetPresetsPanelProps {
  presets: RulesetPreset[];
  onChange: (presets: RulesetPreset[]) => void;
  defaultId: string;
  onDefaultChange: (id: string) => void;
}

/** Settings → Prompts & rulesets: project rulesets (new-project setup + "Sync repo rules"). */
export const RulesetPresetsPanel: React.FC<RulesetPresetsPanelProps> = ({
  presets,
  onChange,
  defaultId,
  onDefaultChange,
}) => {
  const [editingId, setEditingId] = useState(defaultId);
  const editing = presets.find((p) => p.id === editingId) ?? presets[0];
  const isBuiltin = editing?.id === BUILTIN_RULESET_ID;

  const update = (patch: Partial<RulesetPreset>) => {
    if (!editing) return;
    onChange(presets.map((p) => (p.id === editing.id ? { ...p, ...patch } : p)));
  };

  const add = (copyFrom?: RulesetPreset) => {
    const id = `ruleset_${Math.random().toString(36).slice(2, 10)}`;
    const name = copyFrom ? `${copyFrom.name.replace(/ \(built-in\)$/, '')} copy` : 'New ruleset';
    onChange([...presets, { id, name, ruleset: copyFrom?.ruleset ?? '' }]);
    setEditingId(id);
  };

  const remove = () => {
    if (!editing || isBuiltin) return;
    onChange(presets.filter((p) => p.id !== editing.id));
    if (defaultId === editing.id) onDefaultChange(BUILTIN_RULESET_ID);
    setEditingId(BUILTIN_RULESET_ID);
  };

  return (
    <div className="panel-block">
      <div className="panel-block-title">
        <span>Project rulesets</span>
      </div>
      <p className="field-help">
        Default agent rules for setting up and syncing repos.{' '}
        <LearnMore>
          Used by the empty-chat <strong>Setup new project rules</strong> card and the top-bar <strong>Ruleset</strong>{' '}
          menu. Any repo can override the default there. Unedited, the built-in ruleset follows app updates.
        </LearnMore>
      </p>
      <div className="prompt-preset-row">
        <select
          id="settings-ruleset-select"
          className="select-control"
          value={editing?.id ?? ''}
          onChange={(e) => setEditingId(e.target.value)}
        >
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.id === defaultId ? '  ★ default' : ''}
            </option>
          ))}
        </select>
        <button type="button" className="btn btn-secondary" onClick={() => add()} title="New empty ruleset">
          <Plus size={13} /> New
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => editing && add(editing)}
          title="Duplicate this ruleset"
        >
          <Copy size={13} /> Duplicate
        </button>
      </div>
      {editing && (
        <>
          <input
            className="input-control"
            value={editing.name}
            disabled={isBuiltin}
            onChange={(e) => update({ name: e.target.value })}
            placeholder="Ruleset name"
            aria-label="Ruleset name"
          />
          <textarea
            id="settings-ruleset-text"
            className="textarea-control prompt-textarea"
            value={editing.ruleset}
            onChange={(e) => update({ ruleset: e.target.value })}
            placeholder="Rules every repo using this ruleset should follow..."
            rows={12}
          />
          <div className="prompt-preset-row">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={editing.id === defaultId}
              onClick={() => onDefaultChange(editing.id)}
            >
              <Star size={13} />
              {editing.id === defaultId ? 'Default for all repos' : 'Make default'}
            </button>
            {isBuiltin ? (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={!isBuiltinRulesetEdited(presets)}
                onClick={() => update({ ruleset: builtinRuleset().ruleset })}
              >
                <RotateCcw size={13} /> Reset to original
              </button>
            ) : (
              <button type="button" className="btn btn-danger" onClick={remove}>
                <Trash2 size={13} /> Delete ruleset
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
};
