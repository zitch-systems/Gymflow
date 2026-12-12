// Human labels for audit_logs rows. Actions are written two ways: app code
// logs snake_case verbs ('staff_added', 'payout_account_removed') and the
// database triggers log '<op>.<entity>' ('insert.payment'). Both are codes,
// not copy, so the console turns them into sentence-case text here.

const OP_VERB: Record<string, string> = {
  insert: 'recorded',
  create: 'created',
  update: 'updated',
  delete: 'deleted',
  upsert: 'saved',
};

const sentence = (s: string) => {
  const t = s.replace(/[_.]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
};

/** 'insert.payment' → 'Payment recorded'; 'staff_role_changed' → 'Staff role changed'. */
export function auditActionLabel(action: string | null | undefined): string {
  const a = (action ?? '').trim();
  if (!a) return 'Action';
  const dot = a.indexOf('.');
  if (dot > 0) {
    const op = a.slice(0, dot).toLowerCase();
    const entity = a.slice(dot + 1);
    const verb = OP_VERB[op];
    if (verb && entity) return `${sentence(entity)} ${verb}`;
  }
  return sentence(a);
}

/** 'gym_staff_links' → 'Gym staff links'. */
export function auditTableLabel(table: string | null | undefined): string {
  const t = (table ?? '').trim();
  return t ? sentence(t) : '—';
}
