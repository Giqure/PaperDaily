import db from '../db/index.js';

let stmts;
function s() {
  if (!stmts) {
    stmts = {
      byId: db.prepare('SELECT id FROM papers WHERE id = ?'),

      // The latest digest date that has any scope the user follows. Scopes are
      // matched by id (daily_scopes.scope_id = subscriptions.scope_id), so two
      // users' same-named scopes are never conflated.
      latestDate: db.prepare(`
        SELECT MAX(ds.digest_date) AS d
        FROM daily_scopes ds
        JOIN subscriptions sub
          ON sub.scope_id = ds.scope_id AND sub.user_id = @user_id
      `),

      // Daily feed: curated papers under the user's followed scopes on a given
      // digest date, carrying the scope-relative enrichment and the scope name.
      // Dismissed papers are excluded. A paper appearing under several followed
      // scopes is collapsed to its best (lowest) rank via the GROUP BY + MIN.
      dailyByScope: db.prepare(`
        SELECT p.id, p.external_id, p.title, p.abstract, p.authors, p.url,
               p.pdf_url, p.published_at, p.created_at,
               up.state AS state,
               MIN(spr.rank) AS rank,
               -- enrichment from the row that produced the best rank
               (SELECT sp2.tag FROM scope_papers sp2
                  JOIN daily_scopes d2 ON d2.id = sp2.daily_scope_id
                 WHERE sp2.paper_id = p.id AND d2.digest_date = @date
                 ORDER BY sp2.rank LIMIT 1) AS tag,
               (SELECT sp2.tldr FROM scope_papers sp2
                  JOIN daily_scopes d2 ON d2.id = sp2.daily_scope_id
                 WHERE sp2.paper_id = p.id AND d2.digest_date = @date
                 ORDER BY sp2.rank LIMIT 1) AS tldr,
               (SELECT sp2.zh_summary FROM scope_papers sp2
                  JOIN daily_scopes d2 ON d2.id = sp2.daily_scope_id
                 WHERE sp2.paper_id = p.id AND d2.digest_date = @date
                 ORDER BY sp2.rank LIMIT 1) AS zh_summary,
               (SELECT sp2.code FROM scope_papers sp2
                  JOIN daily_scopes d2 ON d2.id = sp2.daily_scope_id
                 WHERE sp2.paper_id = p.id AND d2.digest_date = @date
                 ORDER BY sp2.rank LIMIT 1) AS code,
               GROUP_CONCAT(DISTINCT ds.name) AS scope_names
        FROM scope_papers spr
        JOIN daily_scopes ds ON ds.id = spr.daily_scope_id
        JOIN subscriptions sub ON sub.scope_id = ds.scope_id AND sub.user_id = @user_id
        JOIN papers p ON p.id = spr.paper_id
        LEFT JOIN user_papers up ON up.paper_id = p.id AND up.user_id = @user_id
        WHERE ds.digest_date = @date
          AND (up.state IS NULL OR up.state <> 'dismissed')
        GROUP BY p.id
        ORDER BY rank ASC, COALESCE(p.published_at, p.created_at) DESC, p.id DESC
        LIMIT @limit
      `),

      // Full archive: curated papers under the user's followed scopes across
      // every digest date (not just the latest), so older digests stay
      // browsable. The same paper can appear once per date it was digested, so
      // we group by (paper, date) rather than paper alone. Enrichment is taken
      // from the best-ranked scope_papers row for that paper on that date.
      // Dismissed papers are excluded. @scope_ids (JSON array, or NULL for all)
      // only decides which papers appear: a paper is kept when it's under any
      // of those scopes that date. Its card data (rank, enrichment, scope
      // names) is the same as without the filter.
      allByScope: db.prepare(`
        SELECT p.id, p.external_id, p.title, p.abstract, p.authors, p.url,
               p.pdf_url, p.published_at, p.created_at,
               up.state AS state,
               ds.digest_date AS digest_date,
               MIN(spr.rank) AS rank,
               (SELECT sp2.tag FROM scope_papers sp2
                  JOIN daily_scopes d2 ON d2.id = sp2.daily_scope_id
                 WHERE sp2.paper_id = p.id AND d2.digest_date = ds.digest_date
                 ORDER BY sp2.rank LIMIT 1) AS tag,
               (SELECT sp2.tldr FROM scope_papers sp2
                  JOIN daily_scopes d2 ON d2.id = sp2.daily_scope_id
                 WHERE sp2.paper_id = p.id AND d2.digest_date = ds.digest_date
                 ORDER BY sp2.rank LIMIT 1) AS tldr,
               (SELECT sp2.zh_summary FROM scope_papers sp2
                  JOIN daily_scopes d2 ON d2.id = sp2.daily_scope_id
                 WHERE sp2.paper_id = p.id AND d2.digest_date = ds.digest_date
                 ORDER BY sp2.rank LIMIT 1) AS zh_summary,
               (SELECT sp2.code FROM scope_papers sp2
                  JOIN daily_scopes d2 ON d2.id = sp2.daily_scope_id
                 WHERE sp2.paper_id = p.id AND d2.digest_date = ds.digest_date
                 ORDER BY sp2.rank LIMIT 1) AS code,
               GROUP_CONCAT(DISTINCT ds.name) AS scope_names
        FROM scope_papers spr
        JOIN daily_scopes ds ON ds.id = spr.daily_scope_id
        JOIN subscriptions sub ON sub.scope_id = ds.scope_id AND sub.user_id = @user_id
        JOIN papers p ON p.id = spr.paper_id
        LEFT JOIN user_papers up ON up.paper_id = p.id AND up.user_id = @user_id
        WHERE ds.digest_date BETWEEN @from AND @to
          AND (up.state IS NULL OR up.state <> 'dismissed')
        GROUP BY p.id, ds.digest_date
        HAVING @scope_ids IS NULL
            OR MAX(ds.scope_id IN (SELECT value FROM json_each(@scope_ids))) = 1
        ORDER BY ds.digest_date DESC, rank ASC,
                 COALESCE(p.published_at, p.created_at) DESC, p.id DESC
      `),
      // Archive paging: the newest digest dates before @before (NULL = no bound)
      // that have at least one non-dismissed paper under the user's scopes
      // (only the scopes in @scope_ids when set).
      allDates: db.prepare(`
        SELECT DISTINCT ds.digest_date AS d
        FROM scope_papers spr
        JOIN daily_scopes ds ON ds.id = spr.daily_scope_id
        JOIN subscriptions sub ON sub.scope_id = ds.scope_id AND sub.user_id = @user_id
        LEFT JOIN user_papers up ON up.paper_id = spr.paper_id AND up.user_id = @user_id
        WHERE (@before IS NULL OR ds.digest_date < @before)
          AND (@scope_ids IS NULL OR ds.scope_id IN (SELECT value FROM json_each(@scope_ids)))
          AND (up.state IS NULL OR up.state <> 'dismissed')
        ORDER BY d DESC
        LIMIT @limit
      `),

      // Saved list: every paper the user explicitly saved, newest save first.
      saved: db.prepare(`
        SELECT p.id, p.external_id, p.title, p.abstract, p.authors, p.url,
               p.pdf_url, p.published_at, p.created_at, up.state AS state
        FROM user_papers up
        JOIN papers p ON p.id = up.paper_id
        WHERE up.user_id = @user_id AND up.state = 'saved'
        ORDER BY up.updated_at DESC, up.id DESC
        LIMIT @limit
      `),

      upsertState: db.prepare(`
        INSERT INTO user_papers (user_id, paper_id, state)
        VALUES (@user_id, @paper_id, @state)
        ON CONFLICT(user_id, paper_id)
        DO UPDATE SET state = @state, updated_at = datetime('now')
      `),

      clearState: db.prepare(
        'DELETE FROM user_papers WHERE user_id = @user_id AND paper_id = @paper_id'
      ),
    };
  }
  return stmts;
}

function toPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    externalId: row.external_id,
    title: row.title,
    // The original arXiv abstract. Named `summary` to match the generator's
    // archive JSON (paper.summary); the AI reading lives on `zhSummary`.
    summary: row.abstract,
    authors: row.authors,
    url: row.url,
    pdfUrl: row.pdf_url ?? null,
    publishedAt: row.published_at,
    state: row.state ?? null,
    // Enrichment / scope context (present only on the daily feed).
    tag: row.tag ?? null,
    tldr: row.tldr ?? null,
    zhSummary: row.zh_summary ?? null,
    code: row.code ?? null,
    scopes: row.scope_names ? row.scope_names.split(',') : [],
    // The digest date this row belongs to (present only on the archive feed).
    digestDate: row.digest_date ?? null,
  };
}

export function paperExists(id) {
  return !!s().byId.get(id);
}

/**
 * Daily digest for a user: curated papers under the scopes they follow, from
 * the most recent digest date that has any of those scopes. Empty if the user
 * follows no scopes or none have been collected yet.
 */
export function dailyForUser(userId, limit = 50) {
  const date = s().latestDate.get({ user_id: userId })?.d;
  if (!date) return { date: null, papers: [] };
  const papers = s()
    .dailyByScope.all({ user_id: userId, date, limit })
    .map(toPublic);
  return { date, papers };
}

export function listSaved(userId, limit = 100) {
  return s().saved.all({ user_id: userId, limit }).map(toPublic);
}

/**
 * One page of the full archive for a user: curated papers under the scopes they
 * follow, for the `days` newest digest dates strictly before `before`
 * ('YYYY-MM-DD', or null for the newest). Pages always hold whole dates, so a
 * date's papers never split across pages. `scopeIds` (optional, non-empty
 * array) keeps only papers under any of those followed scopes; unfollowed ids
 * match nothing. Card data is unaffected by the filter. Returns
 * { papers, nextBefore }, where nextBefore is the cursor for the next page
 * (null when there are no older dates). Empty if the user follows no scopes.
 */
export function allForUser(userId, { before = null, days = 3, scopeIds = null } = {}) {
  const scope_ids = scopeIds?.length ? JSON.stringify(scopeIds) : null;
  const dates = s()
    .allDates.all({ user_id: userId, before, scope_ids, limit: days + 1 })
    .map((r) => r.d);
  const page = dates.slice(0, days);
  if (!page.length) return { papers: [], nextBefore: null };
  const papers = s()
    .allByScope.all({
      user_id: userId,
      scope_ids,
      from: page[page.length - 1],
      to: page[0],
    })
    .map(toPublic);
  return { papers, nextBefore: dates.length > days ? page[page.length - 1] : null };
}

export function setPaperState(userId, paperId, state) {
  s().upsertState.run({ user_id: userId, paper_id: paperId, state });
}

export function clearPaperState(userId, paperId) {
  s().clearState.run({ user_id: userId, paper_id: paperId });
}
