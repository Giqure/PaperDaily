import { Router } from 'express';
import { requireAuth } from '../auth/middleware.js';
import { writeLimiter } from '../auth/rate-limit.js';
import { listSubscriptions } from '../subscriptions/queries.js';
import {
  dailyForUser,
  allForUser,
  listSaved,
  paperExists,
  setPaperState,
  clearPaperState,
} from './queries.js';

const router = Router();

const VALID_STATES = new Set(['saved', 'dismissed']);
const DEFAULT_DAILY_LIMIT = 50;
const MAX_DAILY_LIMIT = 100;
// Archive paging is by digest date: each page holds this many whole dates.
const DEFAULT_ALL_DAYS = 3;
const MAX_ALL_DAYS = 14;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Upper bound on scope ids in one archive filter. Well above any real follow
// count; just keeps the query bounded.
const MAX_FILTER_SCOPES = 50;

router.use(requireAuth);

/**
 * GET /api/papers/daily — today's digest: curated papers under the scopes the
 * user follows, from the latest collected digest date, with dismissed ones
 * filtered out. Empty if the user follows no scopes.
 */
router.get('/daily', (req, res) => {
  const limit = clampLimit(req.query.limit, DEFAULT_DAILY_LIMIT, MAX_DAILY_LIMIT);
  const { date, papers } = dailyForUser(req.user.id, limit);
  const scopes = listSubscriptions(req.user.id).map((sub) => scopeRef(sub.scope));
  res.json({ papers, scopes, date });
});

/** GET /api/papers/saved — papers the user has saved. */
router.get('/saved', (req, res) => {
  res.json({ papers: listSaved(req.user.id) });
});

/**
 * GET /api/papers/all — the full archive, one page at a time: curated papers
 * under the user's followed scopes, newest digest date first. Each item carries
 * the digestDate it belongs to so the client can group by date.
 * Query: before (YYYY-MM-DD, optional) — only dates older than this; pass the
 * previous response's nextBefore to get the next page. days (optional) — dates
 * per page. scopeIds (optional) — comma-separated followed scope ids; only
 * papers under any of them are listed.
 * Response: { papers, scopes, nextBefore } (nextBefore null = last page).
 */
router.get('/all', (req, res) => {
  const before = req.query.before;
  if (before != null && (typeof before !== 'string' || !DATE_RE.test(before))) {
    return res.status(400).json({ error: 'before must be a YYYY-MM-DD date.' });
  }
  let scopeIds = null;
  if (req.query.scopeIds != null) {
    scopeIds = parseIdList(req.query.scopeIds);
    if (!scopeIds) {
      return res.status(400).json({
        error: `scopeIds must be 1-${MAX_FILTER_SCOPES} comma-separated positive integers.`,
      });
    }
  }
  const days = clampLimit(req.query.days, DEFAULT_ALL_DAYS, MAX_ALL_DAYS);
  const { papers, nextBefore } = allForUser(req.user.id, {
    before: before ?? null,
    days,
    scopeIds,
  });
  const scopes = listSubscriptions(req.user.id).map((sub) => scopeRef(sub.scope));
  res.json({ papers, scopes, nextBefore });
});

/**
 * PUT /api/papers/:id/state — set this user's relationship to a paper.
 * Body: { state: 'saved' | 'dismissed' | null }. null/absent clears the state.
 */
router.put('/:id/state', writeLimiter, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Invalid paper id.' });
  }

  const state = req.body?.state ?? null;
  if (state !== null && !VALID_STATES.has(state)) {
    return res
      .status(400)
      .json({ error: "state must be 'saved', 'dismissed', or null." });
  }

  if (!paperExists(id)) {
    return res.status(404).json({ error: 'Paper not found.' });
  }

  if (state === null) {
    clearPaperState(req.user.id, id);
  } else {
    setPaperState(req.user.id, id, state);
  }
  res.json({ id, state });
});

// Parse "1,2,3" into unique positive integer ids, or null when malformed,
// empty, or longer than MAX_FILTER_SCOPES.
function parseIdList(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.split(',');
  if (!parts.length || parts.length > MAX_FILTER_SCOPES) return null;
  const ids = new Set();
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const id = Number(part);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    ids.add(id);
  }
  return [...ids];
}

// Parse and clamp a limit query param to [1, max], falling back to a default.
function clampLimit(raw, fallback, max) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

// A scope reference for the feed: the canonical `name` (the client's grouping/
// scrollspy key, matched against each paper's scope names) plus the localized
// display labels. The client picks the label for the active locale and falls
// back to `name`.
function scopeRef(scope) {
  return { name: scope.name, nameEn: scope.nameEn ?? null, nameZh: scope.nameZh ?? null };
}

export default router;
