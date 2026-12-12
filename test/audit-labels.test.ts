import { describe, expect, it } from 'vitest';
import { auditActionLabel, auditTableLabel } from '@/lib/audit-labels';

describe('auditActionLabel', () => {
  it('reads trigger-style op.entity codes', () => {
    expect(auditActionLabel('insert.payment')).toBe('Payment recorded');
    expect(auditActionLabel('update.member_subscription')).toBe('Member subscription updated');
    expect(auditActionLabel('delete.class')).toBe('Class deleted');
  });
  it('sentence-cases snake_case app actions', () => {
    expect(auditActionLabel('staff_role_changed')).toBe('Staff role changed');
    expect(auditActionLabel('gym_provisioned')).toBe('Gym provisioned');
  });
  it('falls back for unknown ops and empty values', () => {
    expect(auditActionLabel('refund.payment')).toBe('Refund payment');
    expect(auditActionLabel(null)).toBe('Action');
    expect(auditActionLabel('')).toBe('Action');
  });
});

describe('auditTableLabel', () => {
  it('humanizes table names', () => {
    expect(auditTableLabel('gym_staff_links')).toBe('Gym staff links');
    expect(auditTableLabel('payments')).toBe('Payments');
    expect(auditTableLabel(null)).toBe('—');
  });
});
