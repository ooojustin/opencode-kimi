/** @jsxImportSource @opentui/solid */
import type { JSX } from "@opentui/solid"
import type { TuiPlugin, TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { Plugin } from "@opencode/plugin/tui"
import { ensureFreshStoredAuth } from "./auth-refresh.ts"
import { decodeUsageRows, UsageRpc } from "./usage-rpc.ts"
import { fetchUsage, parseUsagePayload, type UsageRow } from "./usage.ts"

type UsageViewRow = UsageRow & {
  remaining: number
  percent: number
  ratio: number
}

const BAR_WIDTH = 56
const COMMAND = {
  id: "kimi.usage",
  title: "Kimi usage",
  description: "Show Kimi Code subscription usage",
  slash: { name: "kimi:usage" },
}

type UsagePalette = Pick<TuiPluginApi["theme"]["current"], "text" | "textMuted" | "error" | "warning" | "primary">

type UsageDialogApi = {
  palette: () => UsagePalette
  show: (render: () => JSX.Element, onClose: () => void) => void
  clear: () => void
  toastError: (message: string) => void
}

function usageViewRow(row: UsageRow): UsageViewRow {
  if (row.limit <= 0) {
    return { ...row, remaining: 0, percent: 0, ratio: 0 }
  }
  const remaining = Math.min(Math.max(row.limit - row.used, 0), row.limit)
  const ratio = remaining / row.limit
  return {
    ...row,
    remaining,
    ratio,
    percent: Math.round(ratio * 100),
  }
}

function usageTone(theme: UsagePalette, row: UsageViewRow) {
  if (row.ratio <= 0.1) return theme.error
  if (row.ratio <= 0.3) return theme.warning
  return theme.primary
}

function usageBar(row: UsageViewRow) {
  const complete = Math.round(row.ratio * BAR_WIDTH)
  return {
    complete: "█".repeat(complete),
    empty: "░".repeat(BAR_WIDTH - complete),
  }
}

function UsageLoadingRow(props: { label: string; theme: UsagePalette }): JSX.Element {
  return (
    <box gap={0} width="100%">
      <text fg={props.theme.text}>{props.label}</text>
      <box flexDirection="row" width="100%" overflow="hidden">
        <text fg={props.theme.textMuted} wrapMode="none" overflow="hidden">
          {"░".repeat(BAR_WIDTH)}
        </text>
      </box>
      <box flexDirection="row" width="100%">
        <text fg={props.theme.textMuted}>loading</text>
      </box>
    </box>
  )
}

function UsageDialog(props: { api: UsageDialogApi; rows?: UsageRow[]; loading?: boolean }): JSX.Element {
  const rows = (props.rows ?? []).map(usageViewRow)
  const close = () => props.api.clear()
  const theme = props.api.palette()

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text>
          <span style={{ fg: theme.text, bold: true }}>Kimi Usage</span>
        </text>
        <text fg={theme.textMuted} onMouseUp={close}>
          esc
        </text>
      </box>

      {props.loading ? (
        <box gap={1} paddingBottom={1}>
          <UsageLoadingRow label="Weekly limit" theme={theme} />
          <UsageLoadingRow label="5h limit" theme={theme} />
        </box>
      ) : rows.length === 0 ? (
        <box paddingTop={1} paddingBottom={1}>
          <text fg={theme.textMuted}>No usage data available.</text>
        </box>
      ) : (
        <box gap={1} paddingBottom={1}>
          {rows.map((row) => {
            const tone = usageTone(theme, row)
            const bar = usageBar(row)
            return (
              <box gap={0} width="100%">
                <text fg={theme.text}>{row.label}</text>
                <box flexDirection="row" width="100%" overflow="hidden">
                  <text fg={tone} wrapMode="none" overflow="hidden">
                    {bar.complete}
                  </text>
                  <text fg={theme.textMuted} wrapMode="none" overflow="hidden">
                    {bar.empty}
                  </text>
                </box>
                <box flexDirection="row" justifyContent="space-between" width="100%">
                  <text fg={theme.textMuted}>{row.resetHint ?? ""}</text>
                  <text fg={tone}>{row.percent}% left</text>
                </box>
              </box>
            )
          })}
        </box>
      )}
    </box>
  )
}

function usageError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (
    error &&
    typeof error === "object" &&
    "type" in error &&
    error.type === "unavailable" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message
  }
  return "Failed to fetch Kimi usage."
}

function usageCommand(api: UsageDialogApi, load: (signal: AbortSignal) => Promise<UsageRow[]>) {
  let active: AbortController | undefined

  const dispose = () => active?.abort()
  const run = async () => {
    dispose()
    const request = new AbortController()
    active = request
    let replacing = false
    const onClose = () => {
      if (!replacing) request.abort()
    }
    api.show(() => <UsageDialog api={api} loading />, onClose)
    try {
      const rows = await load(request.signal)
      if (request.signal.aborted) return
      replacing = true
      api.show(() => <UsageDialog api={api} rows={rows} />, onClose)
    } catch (error) {
      if (request.signal.aborted) return
      api.clear()
      api.toastError(usageError(error))
    } finally {
      replacing = false
      if (active === request) active = undefined
    }
  }
  return { run, dispose }
}

const tui: TuiPlugin = async (api) => {
  const command = usageCommand(
    {
      palette: () => api.theme.current,
      show: (render, onClose) => api.ui.dialog.replace(render, onClose),
      clear: () => api.ui.dialog.clear(),
      toastError: (message) => api.ui.toast({ message, variant: "error", duration: 6_000 }),
    },
    async () => {
      const auth = await ensureFreshStoredAuth("v1")
      return parseUsagePayload(await fetchUsage(auth.access))
    },
  )
  api.command.register(() => [
    {
      title: COMMAND.title,
      value: COMMAND.id,
      description: COMMAND.description,
      category: "Kimi",
      slash: COMMAND.slash,
      onSelect: command.run,
    },
  ])
}

const usageTui = Plugin.define({
  id: "opencode-kimi-full-usage",
  setup(context) {
    const rpc = context.client.rpc(UsageRpc)
    const command = usageCommand(
      {
        palette: () => {
          const { text } = context.theme.surface("dialog")
          return {
            text: text.base,
            textMuted: text.muted,
            error: text.feedback.error.base,
            warning: text.feedback.warning.base,
            primary: text.action.primary.base,
          }
        },
        show: (render, onClose) => context.ui.dialog.show(render, onClose),
        clear: () => context.ui.dialog.clear(),
        toastError: (message) => context.ui.toast.show({ message, variant: "error", duration: 6_000 }),
      },
      async (signal) => decodeUsageRows(await rpc.usage({}, { location: context.location, signal })),
    )
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{ ...COMMAND, group: "Kimi", palette: true, run: command.run }],
    }))
    return command.dispose
  },
})

export default {
  ...usageTui,
  tui,
} satisfies Plugin.Definition & TuiPluginModule
