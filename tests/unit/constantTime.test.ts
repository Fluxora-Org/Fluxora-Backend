import { describe, expect, it } from 'vitest';
import { constantTimeEquals } from '../../src/lib/constantTime.js';

describe('constantTimeEquals', () => {
  it('returns true for equal strings', () => {
    expect(constantTimeEquals('same-secret', 'same-secret')).toBe(true);
  });

  it('returns false for different strings of equal length', () => {
    expect(constantTimeEquals('secret-one', 'secret-two')).toBe(false);
  });

  it('treats two empty strings as equal', () => {
    expect(constantTimeEquals('', '')).toBe(true);
  });

  it('returns false for different-length strings', () => {
    expect(constantTimeEquals('short', 'longer-secret')).toBe(false);
  });
});
