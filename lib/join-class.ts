// A class picked on a gym's landing page ("Book" on today's timetable) rides
// through the join flow as a bare class_schedules id, so the new member lands
// on that class instead of a generic dashboard. Every hop re-validates the
// shape: the id only ever becomes `/classes/<uuid>` (a same-origin path the
// member page scopes to their own gym), never an arbitrary redirect target.

import type { Route } from 'next';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The schedule id when `raw` is a well-formed UUID, else null. */
export function classIntent(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  return UUID_RE.test(id) ? id.toLowerCase() : null;
}

/** Where a newly linked member should land: the chosen class, or the dashboard. */
export function memberLanding(classId: string | null): Route {
  return (classId ? `/classes/${classId}` : '/dashboard') as Route;
}

/** The `?class=` query that carries the intent to the next hop ('' when none). */
export function classQuery(classId: string | null): string {
  return classId ? `?class=${classId}` : '';
}

/** /launch, carrying the class through the post-sign-in role router. */
export function launchWithClass(classId: string | null): Route {
  return `/launch${classQuery(classId)}` as Route;
}
