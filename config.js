import { z } from './runtime-core.mjs'

export const Config = z.object({
  enabled: z.boolean().default(true),
  verbose: z.boolean().default(false),
  sampleMs: z.number().int().min(50).max(10000).default(1000),
}).default({})
