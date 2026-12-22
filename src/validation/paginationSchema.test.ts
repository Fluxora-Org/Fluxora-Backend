import { describe, expect, it } from 'vitest';
import { PaginationSchema, MAX_CURSOR_LENGTH } from './paginationSchema.js';

// Structural-format fixture for the shared G-account regex; checksum validation is separate.
const VALID_STELLAR_PUBLIC_KEY = `G${'A'.repeat(55)}`;

describe('stream list query validation', () => {
  it('accepts supported filters and bounded limits', () => {
    const parsed = PaginationSchema.safeParse({
      status: 'active',
      sender: VALID_STELLAR_PUBLIC_KEY,
      recipient: VALID_STELLAR_PUBLIC_KEY,
      limit: '100',
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.limit).toBe(100);
  });

  it('accepts omitted sender and recipient filters', () => {
    expect(PaginationSchema.safeParse({}).success).toBe(true);
  });

  it.each(['sender', 'recipient'] as const)('validates %s as a Stellar public key', (field) => {
    const valid = VALID_STELLAR_PUBLIC_KEY;
    const parsed = PaginationSchema.safeParse({ [field]: valid });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data[field]).toBe(valid);
  });

  it.each(['sender', 'recipient'] as const)('rejects malformed %s values with a field-specific message', (field) => {
    for (const value of ['ABC', 'C' + 'A'.repeat(55), 'G' + 'a'.repeat(55), ' ' + VALID_STELLAR_PUBLIC_KEY]) {
      const parsed = PaginationSchema.safeParse({ [field]: value });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.some(issue => issue.message === `${field} must be a valid Stellar public key (G...)`)).toBe(true);
      }
    }
  });

  it('rejects status values that could otherwise flow into a SQL predicate', () => {
    const parsed = PaginationSchema.safeParse({ status: "active' OR 1=1 --" });

    expect(parsed.success).toBe(false);
  });

  it('rejects unsupported query keys such as an unimplemented sort selector', () => {
    const parsed = PaginationSchema.safeParse({ sort: 'created_at DESC' });

    expect(parsed.success).toBe(false);
  });

  it('accepts a cursor at the 512-character maximum', () => {
    expect(PaginationSchema.safeParse({ cursor: 'a'.repeat(MAX_CURSOR_LENGTH) }).success).toBe(true);
  });

  it('rejects a cursor exceeding 512 characters', () => {
    const parsed = PaginationSchema.safeParse({ cursor: 'a'.repeat(MAX_CURSOR_LENGTH + 1) });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0]?.message).toBe('cursor must be at most 512 characters');
  });

  it('rejects limits outside the documented 1–100 boundary', () => {
    expect(PaginationSchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(PaginationSchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(PaginationSchema.safeParse({ limit: '1' }).success).toBe(true);
  });
});
