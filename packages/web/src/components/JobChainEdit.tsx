import React, { useEffect, useRef, useState } from 'react';
import { Check, Pencil } from 'lucide-react';
import { api } from '../api';
import type { ChainJob, ChainJobSettings, JobChain } from '../types';

export const isUnstartedJob = (job: ChainJob) => job.status === 'pending' && !job.sessionId;

/** Edits to unstarted jobs. The daemon starts no new job between `begin` and `save`/`discard`. */
export function useChainJobEdit(chain: JobChain, run: (fn: () => Promise<{ chain: JobChain }>) => Promise<void>) {
  const [changes, setChanges] = useState<Record<string, Partial<ChainJobSettings>>>({});
  const editing = Boolean(chain.editingJobs);
  const held = useRef(false);
  held.current = editing;

  useEffect(() => {
    setChanges({});
    // Closing the panel discards the edits, so the chain isn't left waiting
    return () => {
      if (held.current) void api.finishChainJobEdit(chain.id, []).catch(() => {});
    };
  }, [chain.id]);

  const finish = (save: boolean) =>
    run(async () => {
      const edited = save
        ? chain.jobs.filter((j) => isUnstartedJob(j) && changes[j.id]).map((j) => ({ ...changes[j.id], id: j.id }))
        : [];
      const result = await api.finishChainJobEdit(chain.id, edited);
      setChanges({});
      return result;
    });

  return {
    editing,
    draft: (job: ChainJob): ChainJobSettings => ({ ...job, ...changes[job.id] }),
    patch: (jobId: string, change: Partial<ChainJobSettings>) =>
      setChanges((all) => ({ ...all, [jobId]: { ...all[jobId], ...change } })),
    begin: () => run(() => api.startChainJobEdit(chain.id)),
    save: () => finish(true),
    discard: () => finish(false),
  };
}

export const ChainJobEditBar: React.FC<{
  chain: JobChain;
  edit: ReturnType<typeof useChainJobEdit>;
  busy: boolean;
}> = ({ chain, edit, busy }) => {
  const finished = chain.status === 'done' || chain.status === 'cancelled';
  if (finished || (!edit.editing && !chain.jobs.some(isUnstartedJob))) return null;
  return (
    <div className="chain-job-edit-bar">
      {edit.editing ? (
        <>
          <span role="status">No new job starts until you save or cancel.</span>
          <button type="button" className="btn btn-secondary btn-xs" disabled={busy} onClick={() => void edit.discard()}>
            Cancel edit
          </button>
          <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void edit.save()}>
            <Check size={11} /> Save changes
          </button>
        </>
      ) : (
        <button
          type="button"
          className="btn btn-secondary btn-xs"
          disabled={busy}
          title="Change the agent, model or effort of jobs that haven't started"
          onClick={() => void edit.begin()}
        >
          <Pencil size={11} /> Edit jobs
        </button>
      )}
    </div>
  );
};
