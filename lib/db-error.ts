// What a person sees when a database write fails.
//
// Postgres error text names tables, constraints and policies ("new row violates
// row-level security policy for table ...", "duplicate key value violates
// unique constraint ..."). It means nothing to a gym owner and describes our
// schema to anyone who reads it. Messages our own functions raise on purpose
// (`raise exception '...'`, SQLSTATE P0001) are written for people, so they
// pass through; common constraint failures get a plain sentence; anything
// else is logged here and replaced with a retry prompt.

type DbError = { message?: string | null; code?: string | null } | null | undefined;

const GENERIC = 'That could not be saved. Please try again.';

export function friendlyDbError(error: DbError, fallback = GENERIC): string {
  const code = error?.code ?? '';
  const message = (error?.message ?? '').trim();
  if (code === 'P0001' && message) return message.slice(0, 300);
  switch (code) {
    case '23505': return 'That already exists. Reload the page to see the current version.';
    case '23503': return 'Something this refers to no longer exists. Reload the page and try again.';
    case '42501': return 'You don’t have permission to do that.';
    case '23502':
    case '23514':
    case '22001':
    case '22P02':
    case '22003':
    case '22007':
    case '22008':
      return 'Some of the details aren’t valid. Check them and try again.';
  }
  console.error('[db-error]', JSON.stringify({ code: code || null, message: message.slice(0, 500) }));
  return fallback;
}
