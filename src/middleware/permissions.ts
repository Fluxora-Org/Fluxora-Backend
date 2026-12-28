/**
 * Permission enum shared by middleware/auth and lib/apiKey to avoid a circular import.
 */
export enum Permission {
  STREAMS_READ = 'streams:read',
  STREAMS_WRITE = 'streams:write',
  ADMIN_PAUSE = 'admin:pause',
  ADMIN_REINDEX = 'admin:reindex',
  INDEXER_REPLAY = 'indexer:replay',
  DLQ_LIST = 'dlq:list',
  DLQ_READ = 'dlq:read',
  DLQ_REPLAY = 'dlq:replay',
  DLQ_DELETE = 'dlq:delete',
  DLQ_CONSUMER_RESUME = 'dlq:consumer:resume',
  AUDIT_READ = 'audit:read',
  AUDIT_WRITE = 'audit:write',
}
