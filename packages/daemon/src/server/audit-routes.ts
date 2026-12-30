import type { Hono } from 'hono';
import type { LocalCodeDatabase } from '../db/database.js';
import { buildAuditBundle } from '../runtime/audit-log.js';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;

/** Read-only routes over the append-only audit log. */
export function registerAuditRoutes(app: Hono, db: LocalCodeDatabase): void {
  // Newest first; without an id, the latest events of every chat
  app.get('/api/audit/events', (c) => {
    const requested = Number(c.req.query('limit'));
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, MAX_LIMIT) : DEFAULT_LIMIT;
    const events = db.listAuditEvents({
      sessionId: c.req.query('sessionId') || undefined,
      chainId: c.req.query('chainId') || undefined,
      limit,
    });
    return c.json({ events });
  });

  app.get('/api/audit/export', (c) => {
    const sessionId = c.req.query('sessionId') || undefined;
    const chainId = c.req.query('chainId') || undefined;
    const format = c.req.query('format') || 'json';
    if (!sessionId && !chainId) return c.json({ error: 'sessionId or chainId is required.' }, 400);
    if (format !== 'json' && format !== 'markdown') return c.json({ error: 'format must be json or markdown.' }, 400);
    const bundle = buildAuditBundle(db, { sessionId, chainId });
    // Kept after its chat or chain is deleted, so only an id that was never recorded is unknown
    if (bundle.events.length === 0) return c.json({ error: 'No audit events recorded for this id.' }, 404);
    if (format === 'markdown') {
      return c.body(bundle.summaryMarkdown, 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    }
    return c.json(bundle);
  });
}
