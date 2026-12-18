import { PROVIDER_ID } from "./constants.ts"
import { kimiHeaders } from "./headers.ts"
import type { KimiModelInfo } from "./oauth.ts"

type ThinkingType = "enabled" | "disabled"

export type KimiBodyFields = {
  prompt_cache_key?: string
  thinking?: { type: ThinkingType }
  reasoning_effort?: string
}

export type KimiHookInput = {
  sessionID: string
  model: {
    providerID: string
    id: string
    options?: Record<string, unknown>
    variants?: Record<string, Record<string, unknown>>
  }
  message: {
    model: {
      variant?: string
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  return value as Record<string, unknown>
}

function asThinking(value: unknown): KimiBodyFields["thinking"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const type = (value as { type?: unknown }).type
  if (type !== "enabled" && type !== "disabled") return
  return { type }
}

function pickEffort(options: Record<string, unknown> | undefined) {
  const effort = options?.reasoning_effort ?? options?.reasoningEffort
  return typeof effort === "string" ? effort : undefined
}

// Models that publish `think_efforts.valid_efforts` (K3 and later) define their
// own effort vocabulary, and it is the only thing their backend accepts — K3
// takes max, which the legacy ladder below would have thrown away. An
// unsupported value falls back to the model's declared default rather than
// being silently dropped, so the request still carries a valid effort.
//
// Models that publish nothing (K2.7) keep kimi-cli's fixed clamp
// (research/kimi-cli/packages/kosong/src/kosong/chat_provider/kimi.py,
// Kimi.with_thinking), which caps at "high".
function clampEffort(effort: string, info: KimiModelInfo | undefined): string {
  const valid = info?.think_efforts?.valid_efforts
  if (valid?.length) {
    if (valid.includes(effort)) return effort
    return info?.think_efforts?.default_effort ?? valid[valid.length - 1]!
  }
  if (effort === "xhigh" || effort === "max") return "high"
  return effort
}

export function resolveKimiBodyFields(input: KimiHookInput, info?: KimiModelInfo): KimiBodyFields | undefined {
  if (input.model.providerID !== PROVIDER_ID) return

  const modelOptions = asRecord(input.model.options)
  const variantOptions = input.message.model.variant
    ? asRecord(input.model.variants?.[input.message.model.variant])
    : undefined

  const fields: KimiBodyFields = { prompt_cache_key: input.sessionID }
  const thinking = asThinking(variantOptions?.thinking) ?? asThinking(modelOptions?.thinking)
  const rawEffort = pickEffort(variantOptions) ?? pickEffort(modelOptions)

  if (rawEffort === "auto") return fields
  // `supports_thinking_type: "only"` means the model always thinks; sending
  // thinking.type=disabled is rejected, so honour the model over the request.
  const canDisableThinking = info?.supports_thinking_type !== "only"
  if (rawEffort === "off") {
    if (canDisableThinking) fields.thinking = { type: "disabled" }
    return fields
  }
  if (rawEffort) fields.reasoning_effort = clampEffort(rawEffort, info)
  const requested = thinking ?? { type: "enabled" as const }
  fields.thinking = requested.type === "disabled" && !canDisableThinking ? { type: "enabled" } : requested
  return fields
}

export function applyKimiBodyFields(target: Record<string, unknown>, fields: KimiBodyFields) {
  target.prompt_cache_key = fields.prompt_cache_key
  if (fields.reasoning_effort) {
    target.reasoning_effort = fields.reasoning_effort
  } else {
    delete target.reasoning_effort
  }
  delete target.reasoningEffort
  if (fields.thinking) {
    target.thinking = fields.thinking
    return
  }
  delete target.thinking
}

// kimi-cli's legacy ladder, used only for models that don't publish their own
// effort vocabulary. clampEffort caps these at "high".
const LEGACY_EFFORTS = ["low", "medium", "high"]

export function variantsFor(info: KimiModelInfo): Record<string, Record<string, unknown>> {
  const efforts = info.think_efforts?.valid_efforts ?? LEGACY_EFFORTS
  const variants: Record<string, Record<string, unknown>> = {
    // "auto" sends no effort at all and lets the server pick.
    auto: { reasoning_effort: "auto" },
  }
  for (const effort of efforts) variants[effort] = { reasoning_effort: effort }
  // Offering "off" on an always-thinking model would be a dead switch.
  if (info.supports_thinking_type !== "only") variants.off = { reasoning_effort: "off" }
  return variants
}

export function applyKimiHeaders(headers: Headers, access: string) {
  for (const [name, value] of Object.entries(kimiHeaders())) headers.set(name, value)
  headers.set("Authorization", `Bearer ${access}`)
}
