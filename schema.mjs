import { z } from './runtime-core.mjs'

export const PERF_PROJECTION_KEY = 'performanceMonitor'
const nullableNumber = z.number().finite().nonnegative().nullable()
const nullableString = z.string().nullable()
const status = z.enum(['running', 'completed', 'cancelled', 'failed'])
const stepSchema = z.object({
  index: z.number().int(), startedAt: z.number(), endedAt: nullableNumber,
  totalMs: nullableNumber, firstTokenMs: nullableNumber,
}).loose()
const toolSchema = z.object({
  callId: z.string(), name: nullableString, source: nullableString,
  startedAt: z.number(), endedAt: nullableNumber, dispatchMs: nullableNumber,
  wallMs: nullableNumber, status,
  phases: z.record(z.string(), z.number().nonnegative()),
}).loose()
const turnSchema = z.object({
  id: z.number().int(), status, model: nullableString, startedAt: z.number(), endedAt: nullableNumber,
  totalMs: nullableNumber, firstTokenMs: nullableNumber,
  llmMs: z.number().nonnegative(), toolMs: z.number().nonnegative(),
  otherMs: z.number().nonnegative(), toolUnionMs: z.number().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  steps: z.array(stepSchema), tools: z.array(toolSchema),
  toolSummary: z.array(z.object({ name: z.string(), source: nullableString, callCount: z.number().int(), totalMs: z.number() })),
  sources: z.array(z.object({ source: nullableString, ms: z.number(), count: z.number(), inclusiveMs: z.number() })),
  hooks: z.array(z.object({ source: z.string(), phase: z.string(), callCount: z.number(), inclusiveMs: z.number() })),
}).loose()
export const viewSchema = z.object({
  version: z.literal(1), turns: z.array(turnSchema), updatedAt: z.number(),
  modelSummary: z.array(z.object({ model: nullableString, turnCount: z.number(), totalMs: z.number(), llmMs: z.number(), toolMs: z.number(), otherMs: z.number(), firstTokenMedianMs: nullableNumber })),
  coverage: z.object({ historyLimited: z.boolean(), observationsTruncated: z.boolean(), incomplete: z.boolean() }),
})
export const stateSchema = z.object({
  version: z.literal(1), turns: z.array(z.any()), observations: z.array(z.any()),
  updatedAt: z.number().optional(), observationCount: z.number().optional(),
  observationsTruncated: z.boolean().optional(),
}).loose()
