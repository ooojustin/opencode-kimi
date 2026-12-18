import { Rpc } from "@opencode/plugin/rpc"
import type { UsageRow } from "./usage.ts"

const emptyObject = { type: "object", additionalProperties: false } as const

export const UsageRpc = Rpc.define({
  id: "kimi-code.usage",
  methods: {
    usage: {
      input: emptyObject,
      output: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            used: { type: "number" },
            limit: { type: "number" },
            resetHint: { type: "string" },
          },
          required: ["label", "used", "limit"],
          additionalProperties: false,
        },
      },
      errors: { unavailable: emptyObject },
    },
  },
  events: {},
})

function isUsageRow(value: unknown): value is UsageRow {
  if (!value || typeof value !== "object") return false
  return (
    "label" in value &&
    typeof value.label === "string" &&
    "used" in value &&
    typeof value.used === "number" &&
    Number.isFinite(value.used) &&
    "limit" in value &&
    typeof value.limit === "number" &&
    Number.isFinite(value.limit) &&
    (!("resetHint" in value) || typeof value.resetHint === "string")
  )
}

export function decodeUsageRows(value: unknown): UsageRow[] {
  if (!Array.isArray(value) || !value.every(isUsageRow))
    throw new Error("The OpenCode server returned invalid Kimi usage data.")
  return value
}
