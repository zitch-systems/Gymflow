const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether an id from an address could name a row at all. Postgres refuses to
 *  compare a uuid column with anything else, so a page that asks with a mangled
 *  id gets an error where the honest answer is "not found". */
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_RE.test(value);
