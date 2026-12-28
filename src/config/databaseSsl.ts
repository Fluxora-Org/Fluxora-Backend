export type DatabaseSsl = false | { rejectUnauthorized: boolean };

export function parseDatabaseSsl(raw: string | undefined): DatabaseSsl {
  const value = raw?.trim().toLowerCase();
  if (!value || value === 'false' || value === '0') return false;
  if (value === 'true' || value === '1') return { rejectUnauthorized: true };
  if (value === 'no-verify') return { rejectUnauthorized: false };
  throw new Error('DATABASE_SSL must be one of: true, false, 1, 0, no-verify');
}
