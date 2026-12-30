import React, { useCallback, useEffect, useState } from 'react';
import {
  Cpu,
  Download,
  FolderPlus,
  HardDrive,
  Loader2,
  Play,
  Power,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  AppSettings,
  HfGgufFile,
  HfModelResult,
  ModelFit,
  NativeEngineVariant,
  NativeJob,
  NativeModelFile,
  NativeStatus,
} from '../types';
import { confirmDialog } from '../utils/app-dialog';
import { HelperModelSetting } from './HelperModelSetting';
import { SpeculationSetting } from './SpeculationSetting';

export type NativeForm = Pick<
  AppSettings,
  | 'nativeEngineVariant'
  | 'nativeModelDirs'
  | 'nativeContextLength'
  | 'nativeModelContext'
  | 'nativeModelSpeculation'
  | 'nativeGpuLayers'
  | 'nativeFlashAttention'
  | 'kvCacheQuant'
  | 'nativeMoeOffload'
  | 'nativeHelperEnabled'
  | 'nativeHelperModelId'
  | 'nativeUseMmproj'
  | 'nativeExtraArgs'
>;

const VARIANT_LABELS: Record<NativeEngineVariant, string> = {
  cuda: 'CUDA (NVIDIA GPUs, fastest on NVIDIA)',
  vulkan: 'Vulkan (any GPU: NVIDIA / AMD / Intel, Steam Deck)',
  cpu: 'CPU only',
  metal: 'Metal (Apple Silicon)',
};

/** The chosen value, else the default the daemon worked out for this model and the free memory. */
export function contextFor(m: NativeModelFile | undefined, form: NativeForm): number {
  if (!m) return form.nativeContextLength;
  const max = m.maxContextLength;
  const chosen = form.nativeModelContext?.[m.id];
  const value = chosen && chosen > 0 ? chosen : max && m.defaultContextLength ? m.defaultContextLength : form.nativeContextLength;
  return Math.max(512, max ? Math.min(value, max) : value);
}

export const FIT_LABELS: Record<ModelFit, string> = {
  gpu: 'fits in VRAM',
  'moe-ram': 'MoE, uses RAM',
  'dense-ram': 'dense, slow on CPU',
  disk: 'larger than RAM, streams from SSD (very slow, best for unattended jobs)',
};

/** Where the model runs, or that it can't right now. */
export function fitLabel(m: Pick<NativeModelFile, 'fit' | 'memoryShort'>): string | null {
  if (m.memoryShort) {
    return `not enough free memory now (needs about ${formatBytes(m.memoryShort.neededBytes)}, ${formatBytes(m.memoryShort.freeBytes)} usable)`;
  }
  return m.fit ? FIT_LABELS[m.fit] : null;
}

/** Hint for a file that isn't downloaded yet, so whether it is MoE or dense is unknown. */
export function downloadFitLabel(size: number, memory: NativeStatus['memory'] | undefined): string | null {
  if (!memory) return null;
  const needed = size / 0.9;
  if (memory.gpuBytes !== undefined && needed <= memory.gpuBytes) return FIT_LABELS.gpu;
  if (needed > memory.totalBytes) return FIT_LABELS.disk;
  return memory.gpuBytes === undefined ? null : 'bigger than VRAM: partly CPU';
}

function gpuMemoryLabel(gpu: NativeStatus['gpu']): string {
  const gb = (mib: number) => (mib / 1024).toFixed(0);
  if (gpu.integrated) {
    const usable = (gpu.vramMiB ?? 0) + (gpu.sharedMiB ?? 0);
    return usable ? ` · up to ${gb(usable)} GB shared with RAM` : '';
  }
  return gpu.vramMiB ? ` · ${gb(gpu.vramMiB)} GB VRAM` : '';
}

export function formatBytes(n?: number): string {
  if (!n && n !== 0) return '';
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return `${Math.round(n / 1e3)} KB`;
}

const JobRow: React.FC<{ job: NativeJob; onCancel: (id: string) => void }> = ({ job, onCancel }) => {
  const pct = job.total ? Math.min(100, Math.round(((job.received ?? 0) / job.total) * 100)) : null;
  return (
    <div className={`native-job ${job.status}`}>
      <div className="native-job-head">
        <span className="native-job-label">{job.label}</span>
        {job.status === 'running' ? (
          <button type="button" className="btn-icon btn-icon-sm" title="Cancel" aria-label="Cancel" onClick={() => onCancel(job.id)}>
            <X size={13} />
          </button>
        ) : (
          <span className={`badge ${job.status === 'done' ? 'emerald' : job.status === 'error' ? 'coral' : ''}`}>
            {job.status}
          </span>
        )}
      </div>
      {job.status === 'running' && (
        <div className="native-progress">
          <div className="native-progress-bar" style={{ width: `${pct ?? 5}%` }} />
        </div>
      )}
      <div className="native-job-msg">
        {job.message}
        {job.status === 'running' && job.total
          ? ` · ${formatBytes(job.received)} / ${formatBytes(job.total)}${pct !== null ? ` (${pct}%)` : ''}`
          : ''}
      </div>
    </div>
  );
};

interface Props {
  form: NativeForm;
  setForm: (patch: Partial<NativeForm>) => void;
  /** Saves the model folders at once, without the rest of the form */
  saveModelDirs: (dirs: string[]) => Promise<void>;
  /** Whether chats currently use the built-in engine */
  active: boolean;
}

export const NativeModelsPanel: React.FC<Props> = ({ form, setForm, saveModelDirs, active }) => {
  const [status, setStatus] = useState<NativeStatus | null>(null);
  const [models, setModels] = useState<NativeModelFile[]>([]);
  const [error, setError] = useState('');
  const [busyModel, setBusyModel] = useState<string | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [newDir, setNewDir] = useState('');
  const [savingDirs, setSavingDirs] = useState(false);
  /** Result of the last action in My models, shown there because the top of the panel is scrolled away */
  const [libraryNote, setLibraryNote] = useState<{ text: string; error: boolean } | null>(null);

  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<HfModelResult[] | null>(null);
  const [repo, setRepo] = useState<string | null>(null);
  const [files, setFiles] = useState<HfGgufFile[] | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [st, lib] = await Promise.all([api.nativeStatus(), api.nativeModels()]);
      setStatus(st);
      setModels(lib.models);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const busy =
    status?.server.status === 'loading' || Boolean(status?.jobs.some((j) => j.status === 'running'));

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Poll quickly while something is happening, slowly otherwise
  useEffect(() => {
    const t = setInterval(() => void refresh(), busy || busyModel ? 1200 : 5000);
    return () => clearInterval(t);
  }, [refresh, busy, busyModel]);

  // Reload the library when a download finishes
  const doneCount = status?.jobs.filter((j) => j.status === 'done').length ?? 0;
  useEffect(() => {
    if (doneCount > 0) void api.nativeModels().then((r) => setModels(r.models)).catch(() => {});
  }, [doneCount]);

  useEffect(() => {
    if (!showLogs) return;
    const load = () => void api.nativeLogs().then((r) => setLogs(r.lines)).catch(() => {});
    load();
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [showLogs]);

  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    void refresh();
  };

  const variant: NativeEngineVariant =
    (form.nativeEngineVariant || status?.recommendedVariant || 'vulkan') as NativeEngineVariant;
  const installed = status?.engines.find((e) => e.variant === variant);
  const server = status?.server;

  const inLibrary = async (fn: () => Promise<string | void>) => {
    setLibraryNote(null);
    try {
      const text = await fn();
      if (text) setLibraryNote({ text, error: false });
    } catch (err) {
      setLibraryNote({ text: err instanceof Error ? err.message : String(err), error: true });
    }
    void refresh();
  };

  const changeModelDirs = (dirs: string[], added?: string) =>
    inLibrary(async () => {
      setSavingDirs(true);
      try {
        await saveModelDirs(dirs);
        const found = (await api.nativeModels()).models;
        setModels(found);
        if (!added) return;
        setNewDir('');
        const count = found.filter((m) => !models.some((old) => old.path === m.path)).length;
        return count
          ? `Folder added: ${count} new model${count === 1 ? '' : 's'} found.`
          : `Folder added, but no new .gguf models were found in ${added}. Check the path.`;
      } finally {
        setSavingDirs(false);
      }
    });

  const loadModel = (m: NativeModelFile) =>
    inLibrary(async () => {
      if (m.memoryShort) {
        const ok = await confirmDialog(
          `${m.name} needs about ${formatBytes(m.memoryShort.neededBytes)}, but only ${formatBytes(m.memoryShort.freeBytes)} can be used now. ` +
            'Loading it can freeze the computer and close other programs. Close some programs first, or choose a smaller model.',
          { confirmLabel: 'Load anyway', danger: true }
        );
        if (!ok) return;
      }
      setBusyModel(m.id);
      try {
        await api.nativeLoad(m.id, {
          // The daemon fits its own default to the memory free at that moment
          contextLength: form.nativeModelContext?.[m.id] || !m.maxContextLength ? contextFor(m, form) : undefined,
          allowLowMemory: Boolean(m.memoryShort),
          gpuLayers: form.nativeGpuLayers,
          flashAttention: form.nativeFlashAttention,
          kvCacheQuant: form.kvCacheQuant,
          moeOffload: form.nativeMoeOffload,
          useMmproj: form.nativeUseMmproj,
          extraArgs: form.nativeExtraArgs,
        });
      } finally {
        setBusyModel(null);
      }
    });

  const search = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!query.trim()) return;
    setSearching(true);
    setRepo(null);
    setFiles(null);
    await run(async () => setResults((await api.hfSearch(query.trim())).results));
    setSearching(false);
  };

  const openRepo = async (id: string) => {
    setRepo(id);
    setFiles(null);
    await run(async () => setFiles((await api.hfFiles(id)).files));
  };

  // Model whose context the slider edits: the loaded one, else the first in the library
  const [ctxModelId, setCtxModelId] = useState<string | null>(null);
  const ctxModel =
    models.find((m) => m.id === ctxModelId) ??
    models.find((m) => m.id === server?.modelId) ??
    models[0];
  const ctxMax = ctxModel?.maxContextLength ?? 131072;
  const ctxValue = contextFor(ctxModel, form);
  const ctxIsCustom = Boolean(ctxModel && form.nativeModelContext?.[ctxModel.id]);
  const setCtx = (v: number) => {
    if (!ctxModel) {
      setForm({ nativeContextLength: v });
      return;
    }
    setForm({ nativeModelContext: { ...(form.nativeModelContext ?? {}), [ctxModel.id]: v } });
  };
  const resetCtx = () => {
    if (!ctxModel) return;
    const next = { ...(form.nativeModelContext ?? {}) };
    delete next[ctxModel.id];
    setForm({ nativeModelContext: next });
  };

  const memory = status?.memory;

  return (
    <div className="native-panel">
      {error && <div className="toast-banner error">{error}</div>}

      {/* ---- Engine ---- */}
      <div className="panel-block">
        <div className="panel-block-title">
          <span>
            <Cpu size={14} /> Engine (llama.cpp)
          </span>
          {status && (
            <span className="field-help m-0">
              {status.gpu.name
                ? `${status.gpu.name}${gpuMemoryLabel(status.gpu)}`
                : 'No NVIDIA or AMD GPU detected'}
            </span>
          )}
        </div>
        <p className="field-help">
          AgenticDeck runs GGUF models itself with the open-source llama.cpp server, no LM Studio needed. The engine is
          downloaded once into AgenticDeck&apos;s data folder.
        </p>
        <div className="prompt-preset-row">
          <select
            className="select-control"
            value={form.nativeEngineVariant}
            onChange={(e) => setForm({ nativeEngineVariant: e.target.value as NativeForm['nativeEngineVariant'] })}
            aria-label="Engine build"
          >
            <option value="">
              Recommended{status ? `: ${VARIANT_LABELS[status.recommendedVariant]}` : ''}
            </option>
            {(status?.supportedVariants ?? []).map((v) => (
              <option key={v} value={v}>
                {VARIANT_LABELS[v]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void run(() => api.nativeInstallEngine(variant))}
          >
            <Download size={13} /> {installed ? 'Update' : 'Install'}
          </button>
          {installed && (
            <button
              type="button"
              className="btn-icon"
              disabled={busy}
              title="Remove this engine build"
              aria-label="Remove this engine build"
              onClick={() => void run(() => api.nativeRemoveEngine(variant))}
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
        <div className="field-help">
          {installed
            ? `Installed: llama.cpp ${installed.tag} (${installed.variant}). Update downloads the newest build.`
            : `Not installed. ${variant === 'cuda' ? 'The CUDA build is about 650 MB (includes the CUDA runtime).' : 'About 30 MB.'}`}
          {status && status.engines.length > 0 && !installed && (
            <> Other installed builds: {status.engines.map((e) => `${e.variant} (${e.tag})`).join(', ')}.</>
          )}
        </div>
        {status?.jobs
          .filter((j) => j.kind === 'engine' && (j.status === 'running' || Date.now() - (j.finishedAt ?? 0) < 60_000))
          .map((j) => (
            <JobRow key={j.id} job={j} onCancel={(id) => void run(() => api.cancelNativeJob(id))} />
          ))}
      </div>

      {/* ---- Loaded model ---- */}
      <div className="panel-block">
        <div className="panel-block-title">
          <span>
            <Power size={14} /> Loaded model
          </span>
          <span className={`badge ${server?.status === 'loaded' ? 'emerald' : server?.status === 'error' ? 'coral' : server?.status === 'loading' ? 'amber' : ''}`}>
            {server?.status ?? '…'}
          </span>
        </div>
        {server?.status === 'loaded' || server?.status === 'loading' ? (
          <div className="native-loaded">
            <div>
              <strong>{server.modelName}</strong>
              <div className="field-help m-0">
                {server.status === 'loading'
                  ? 'Loading into memory…'
                  : `Context ${server.contextLength?.toLocaleString()} tokens · ${server.engineVariant} · llama.cpp ${server.engineTag}`}
              </div>
              {server.note && <div className="field-help native-note">{server.note}</div>}
            </div>
            <button type="button" className="btn btn-secondary" onClick={() => void run(() => api.nativeUnload())}>
              Unload
            </button>
          </div>
        ) : (
          <p className="field-help">
            {server?.status === 'error'
              ? server.error
              : active
                ? 'Nothing loaded. Load a model below, or just pick one in a chat and send a message: it loads automatically.'
                : 'Nothing loaded.'}
          </p>
        )}
        <button type="button" className="btn-link" onClick={() => setShowLogs((v) => !v)}>
          {showLogs ? 'Hide' : 'Show'} engine log
        </button>
        {showLogs && <pre className="native-logs">{logs.slice(-150).join('\n') || 'No output yet.'}</pre>}
      </div>

      {/* ---- Load settings ---- */}
      <div className="panel-block">
        <div className="panel-block-title">
          <span>Load settings</span>
        </div>
        {models.length > 1 && (
          <select
            className="select-control"
            value={ctxModel?.id ?? ''}
            onChange={(e) => setCtxModelId(e.target.value)}
            aria-label="Model to configure"
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        )}
        <div className="native-ctx">
          <div className="native-ctx-head">
            <label htmlFor="native-ctx">Context length</label>
            <span className="native-ctx-controls">
              {ctxIsCustom && (
                <button
                  type="button"
                  className="btn-icon btn-icon-sm"
                  title="Back to the default (70% of the maximum, or less if memory is short)"
                  aria-label="Reset context length to default"
                  onClick={resetCtx}
                >
                  <Trash2 size={13} />
                </button>
              )}
              <input
                id="native-ctx"
                type="number"
                min={2048}
                max={ctxMax}
                step={1024}
                className="input-control native-ctx-input"
                value={ctxValue}
                onChange={(e) => setCtx(Math.min(ctxMax, Math.max(512, Number(e.target.value) || 0)))}
              />
            </span>
          </div>
          <div className="field-help m-0">
            {ctxModel?.maxContextLength ? (
              <>
                Model supports up to <code>{ctxModel.maxContextLength.toLocaleString()}</code> tokens
                {!ctxIsCustom && ' · default: up to 70%, limited by free memory'}
              </>
            ) : (
              'Maximum unknown for this model'
            )}
          </div>
          <input
            type="range"
            className="native-ctx-slider"
            min={2048}
            max={ctxMax}
            step={1024}
            value={ctxValue}
            onChange={(e) => setCtx(Number(e.target.value))}
            aria-label="Context length slider"
          />
        </div>
        {ctxModel && (
          <SpeculationSetting
            model={ctxModel}
            value={form.nativeModelSpeculation?.[ctxModel.id] ?? 'off'}
            extraArgs={form.nativeExtraArgs}
            engineInstalled={Boolean(status && status.engines.length > 0)}
            supported={Boolean(status?.speculationSupported)}
            job={status?.jobs.find((j) => j.kind === 'compare' && j.modelId === ctxModel.id)}
            comparing={Boolean(status?.jobs.some((j) => j.kind === 'compare' && j.status === 'running'))}
            onChange={(mode) =>
              setForm({ nativeModelSpeculation: { ...(form.nativeModelSpeculation ?? {}), [ctxModel.id]: mode } })
            }
            onCompare={() => void run(() => api.nativeCompareSpeed(ctxModel.id))}
            onCancel={(id) => void run(() => api.cancelNativeJob(id))}
          />
        )}
        <div className="native-grid two">
          <div className="field-group">
            <label htmlFor="native-ngl">GPU layers</label>
            <input
              id="native-ngl"
              type="number"
              min={-1}
              className="input-control"
              value={form.nativeGpuLayers}
              onChange={(e) => setForm({ nativeGpuLayers: Number(e.target.value) })}
            />
          </div>
          <div className="field-group">
            <label htmlFor="native-fa">Flash attention</label>
            <select
              id="native-fa"
              className="select-control"
              value={form.nativeFlashAttention}
              onChange={(e) => setForm({ nativeFlashAttention: e.target.value as NativeForm['nativeFlashAttention'] })}
            >
              <option value="auto">Auto</option>
              <option value="on">On</option>
              <option value="off">Off</option>
            </select>
          </div>
        </div>
        <p className="field-help">
          GPU layers <code>-1</code> = automatic: llama.cpp fits as much of the model into free VRAM as it can and keeps the
          rest in RAM. More context uses more memory and runs a bit slower. If it doesn&apos;t fit, AgenticDeck halves it
          and tries again.
        </p>
        <div className="field-group">
          <label htmlFor="native-kv-quant">KV-cache precision</label>
          <select
            id="native-kv-quant"
            className="select-control"
            value={form.kvCacheQuant ?? 'auto'}
            onChange={(e) => setForm({ kvCacheQuant: e.target.value as NativeForm['kvCacheQuant'] })}
          >
            <option value="auto">Auto (q8_0)</option>
            <option value="f16">Full precision (f16)</option>
          </select>
        </div>
        <p className="field-help">
          Quantizes the KV cache to q8_0 (~half the context memory) when flash attention is enabled.
        </p>
        <div className="field-group">
          <label htmlFor="native-moe">Automatic MoE offloading</label>
          <select
            id="native-moe"
            className="select-control"
            value={form.nativeMoeOffload}
            onChange={(e) => setForm({ nativeMoeOffload: e.target.value as NativeForm['nativeMoeOffload'] })}
          >
            <option value="auto">Default (on with the CUDA engine)</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </div>
        <p className="field-help">
          For Mixture-of-Experts models bigger than VRAM: keeps the experts in RAM and the most used ones in VRAM. Not used
          when GPU layers is set by hand, on the CPU engine, or when the extra arguments already control offloading.
        </p>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={form.nativeUseMmproj}
            onChange={(e) => setForm({ nativeUseMmproj: e.target.checked })}
          />
          <span>Load the vision projector (image input) when a model has one</span>
        </label>
        <div className="field-group">
          <label htmlFor="native-extra">Extra llama-server arguments (advanced)</label>
          <input
            id="native-extra"
            className="input-control"
            value={form.nativeExtraArgs}
            placeholder="e.g. --n-cpu-moe 10 --cache-type-k q8_0"
            onChange={(e) => setForm({ nativeExtraArgs: e.target.value })}
          />
        </div>
        <p className="field-help">Save Settings to keep these. They apply the next time a model loads.</p>
      </div>

      <HelperModelSetting form={form} setForm={setForm} />

      {/* ---- Library ---- */}
      <div className="panel-block">
        <div className="panel-block-title">
          <span>
            <HardDrive size={14} /> My models ({models.length})
          </span>
          <button type="button" className="btn-icon btn-icon-sm" title="Rescan folders" aria-label="Rescan model folders" onClick={() => void refresh()}>
            <RefreshCw size={13} />
          </button>
        </div>
        {status && models.length > 0 && status.engines.length === 0 && (
          <div className="native-engine-missing" role="status">
            <span>The llama.cpp engine isn&apos;t installed yet, so models can&apos;t be loaded.</span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void inLibrary(async () => void (await api.nativeInstallEngine(variant)))}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <Download size={13} />} Install engine
            </button>
          </div>
        )}
        {libraryNote && (
          <div className={libraryNote.error ? 'toast-banner error' : 'field-help'} role="status">
            {libraryNote.text}
          </div>
        )}
        {models.length === 0 ? (
          <p className="field-help">No GGUF models found yet. Download one below or add a folder that contains .gguf files.</p>
        ) : (
          <div className="native-model-list">
            {models.map((m) => {
              const isLoaded = server?.modelId === m.id && server.status === 'loaded';
              return (
                <div key={m.id} className={`native-model-row${isLoaded ? ' loaded' : ''}`}>
                  <div className="native-model-info">
                    <span className="native-model-name" title={m.path}>
                      {m.name}
                    </span>
                    <span className="native-model-meta">
                      {[
                        m.architecture,
                        m.sizeLabel,
                        m.quantization,
                        formatBytes(m.sizeBytes),
                        m.maxContextLength ? `max ${Math.round(m.maxContextLength / 1024)}K ctx` : null,
                        m.mmprojPath ? 'vision' : null,
                        isLoaded ? null : fitLabel(m),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                  {isLoaded ? (
                    <span className="badge emerald">loaded</span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={Boolean(busyModel) || server?.status === 'loading' || !status?.engines.length}
                      title={status?.engines.length ? 'Load this model' : 'Install the engine first'}
                      onClick={() => void loadModel(m)}
                    >
                      {busyModel === m.id ? <Loader2 size={13} className="spin" /> : <Play size={13} />} Load
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <div className="field-help mt-3">
          Scanned folders:
          <ul className="native-dir-list">
            {(status?.modelDirs ?? []).map((d) => (
              <li key={d}>
                <code>{d}</code>
                {form.nativeModelDirs.some((x) => x.toLowerCase() === d.toLowerCase()) && (
                  <button
                    type="button"
                    className="btn-icon btn-icon-xs"
                    title="Remove folder"
                    aria-label={`Remove folder ${d}`}
                    disabled={savingDirs}
                    onClick={() =>
                      void changeModelDirs(form.nativeModelDirs.filter((x) => x.toLowerCase() !== d.toLowerCase()))
                    }
                  >
                    <X size={12} />
                  </button>
                )}
              </li>
            ))}
            {form.nativeModelDirs
              .filter((d) => !(status?.modelDirs ?? []).some((x) => x.toLowerCase() === d.toLowerCase()))
              .map((d) => (
                <li key={d}>
                  <code>{d}</code>
                  <button
                    type="button"
                    className="btn-icon btn-icon-xs"
                    title="Remove folder"
                    aria-label={`Remove folder ${d}`}
                    disabled={savingDirs}
                    onClick={() => void changeModelDirs(form.nativeModelDirs.filter((x) => x !== d))}
                  >
                    <X size={12} />
                  </button>
                </li>
              ))}
          </ul>
        </div>
        <div className="prompt-preset-row">
          <input
            className="input-control"
            placeholder="Add a folder with .gguf models, e.g. ~/models"
            value={newDir}
            onChange={(e) => setNewDir(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-secondary"
            disabled={!newDir.trim() || savingDirs}
            onClick={() => void changeModelDirs([...new Set([...form.nativeModelDirs, newDir.trim()])], newDir.trim())}
          >
            {savingDirs ? <Loader2 size={13} className="spin" /> : <FolderPlus size={13} />} Add
          </button>
        </div>
      </div>

      {/* ---- Hugging Face ---- */}
      <div className="panel-block">
        <div className="panel-block-title">
          <span>
            <Download size={14} /> Download from Hugging Face
          </span>
        </div>
        <form className="prompt-preset-row" onSubmit={(e) => void search(e)}>
          <input
            className="input-control"
            placeholder="Search GGUF models, e.g. qwen3 coder, gemma 4, gpt-oss"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button type="submit" className="btn btn-secondary" disabled={searching || !query.trim()}>
            {searching ? <Loader2 size={13} className="spin" /> : <Search size={13} />} Search
          </button>
        </form>
        {status?.jobs
          .filter((j) => j.kind === 'download')
          .map((j) => (
            <JobRow key={j.id} job={j} onCancel={(id) => void run(() => api.cancelNativeJob(id))} />
          ))}
        {repo ? (
          <div className="native-hf">
            <div className="native-hf-head">
              <button type="button" className="btn-link" onClick={() => setRepo(null)}>
                ← Results
              </button>
              <a href={`https://huggingface.co/${repo}`} target="_blank" rel="noreferrer">
                {repo}
              </a>
            </div>
            {!files ? (
              <p className="field-help">
                <Loader2 size={13} className="spin" /> Loading files…
              </p>
            ) : files.length === 0 ? (
              <p className="field-help">No GGUF files in this repo.</p>
            ) : (
              files.map((f) => {
                const fit = f.isProjector ? null : downloadFitLabel(f.size, memory);
                return (
                  <div key={f.path} className="native-model-row">
                    <div className="native-model-info">
                      <span className="native-model-name">{f.path.split('/').pop()}</span>
                      <span className="native-model-meta">
                        {[
                          f.isProjector ? 'vision projector (download next to the model)' : f.quantization,
                          formatBytes(f.size),
                          f.parts.length > 1 ? `${f.parts.length} parts` : null,
                          fit,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => void run(() => api.hfDownload(repo, f.path))}
                    >
                      <Download size={13} /> Download
                    </button>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          results && (
            <div className="native-hf">
              {results.length === 0 ? (
                <p className="field-help">No GGUF models found.</p>
              ) : (
                results.map((r) => (
                  <button key={r.id} type="button" className="native-hf-result" onClick={() => void openRepo(r.id)}>
                    <span>{r.id}</span>
                    <span className="native-model-meta">
                      ↓ {r.downloads.toLocaleString()} · ♥ {r.likes.toLocaleString()}
                    </span>
                  </button>
                ))
              )}
            </div>
          )
        )}
        <p className="field-help">Models are saved in AgenticDeck&apos;s data folder under <code>models/</code>.</p>
      </div>
    </div>
  );
};
