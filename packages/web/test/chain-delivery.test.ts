import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChainPrStatus, DEFAULT_DELIVERY, DeliveryFields, deliveryInput } from '../src/components/ChainDelivery';
import type { JobChain } from '../src/types';
import { chainProgress, isDelivering, splitLinks } from '../src/utils/job-chains';

const chain = (patch: Partial<JobChain>) =>
  ({ status: 'running', deliveryMode: 'pr', jobs: [{ status: 'done' }], ...patch }) as unknown as JobChain;

describe('job chain Pull Request delivery status', () => {
  it('says what a chain with no job left is doing', () => {
    expect(chainProgress(chain({})).label).toBe('PR');
    expect(chainProgress(chain({ ciStatus: 'pending' })).label).toBe('CI');
    expect(isDelivering(chain({ deliveryMode: 'branch' }))).toBe(false);
    expect(isDelivering(chain({ jobs: [{ status: 'running' }] as never }))).toBe(false);
  });

  it('splits links out of a pause message', () => {
    expect(splitLinks('build: https://github.com/o/r/runs/1\nPR: https://github.com/o/r/pull/3.')).toEqual([
      'build: ',
      'https://github.com/o/r/runs/1',
      '\nPR: ',
      'https://github.com/o/r/pull/3',
      '.',
    ]);
  });

  it('sends nothing for the current branch and the options for a Pull Request', () => {
    expect(deliveryInput(DEFAULT_DELIVERY)).toEqual({});
    expect(deliveryInput({ mode: 'pr', base: ' develop ', draft: true, waitForCi: true })).toEqual({
      deliveryMode: 'pr',
      prBaseBranch: 'develop',
      prDraft: true,
      waitForCiChecks: true,
    });
  });

  it('renders the options only for a Pull Request, and the PR link with its CI badge', () => {
    const fields = (mode: 'branch' | 'pr') =>
      renderToStaticMarkup(createElement(DeliveryFields, { value: { ...DEFAULT_DELIVERY, mode }, onChange: () => {} }));
    expect(fields('branch')).not.toContain('Wait for CI checks');
    expect(fields('pr')).toContain('Wait for CI checks');
    const status = renderToStaticMarkup(
      createElement(ChainPrStatus, {
        chain: chain({ prUrl: 'https://github.com/o/r/pull/3', prNumber: 3, ciStatus: 'failed' }),
      })
    );
    expect(status).toContain('href="https://github.com/o/r/pull/3"');
    expect(status).toContain('CI failed');
  });
});
