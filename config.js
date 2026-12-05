import { z } from './runtime-core.mjs'

export const Config = z.object({
  enabled: z.boolean().default(true),
  verbose: z.boolean().default(false),
  /** How long hook observations are aggregated in memory before a checkpoint. */
  checkpointMs: z.number().int().min(1000).max(600000).default(30000),
  /** @deprecated Legacy alias of checkpointMs. */
  sampleMs: z.number().int().min(50).max(600000).optional(),
  /** Rows written per persisted record; larger batches are split, never dropped. */
  maxRowsPerRecord: z.number().int().min(10).max(500).default(120),
  /** Non-forced checkpoints allowed per turn; turn end always drains. */
  maxRecordsPerTurn: z.number().int().min(0).max(50).default(8),
  /** Hard cap of persisted records per session. */
  maxRecordsPerSession: z.number().int().min(10).max(5000).default(400),
  /** Hard cap of persisted rows per session. */
  maxRowsPerSession: z.number().int().min(100).max(200000).default(20000),
  /** Rows buffered in memory per session before new observations are dropped. */
  maxPendingRows: z.number().int().min(50).max(5000).default(500),
  /** Base delay of the exponential write backoff. */
  retryBaseMs: z.number().int().min(1).max(60000).default(1000),
  /** Consecutive write failures before persistence pauses for this session. */
  maxWriteAttempts: z.number().int().min(1).max(20).default(6),
}).default({})
