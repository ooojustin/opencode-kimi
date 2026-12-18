import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import tui from "../src/tui.tsx"
import { UsageRpc } from "../src/usage-rpc.ts"

type Layer = ReturnType<Parameters<Plugin.Context["keymap"]["layer"]>[0]>
type UsageCall = (input: unknown, options: { location: unknown; signal: AbortSignal }) => Promise<unknown>

async function usageTui(call: UsageCall) {
  let command: NonNullable<Layer["commands"]>[number] | undefined
  let onClose: (() => void) | undefined
  let dialogs = 0
  const errors: string[] = []
  const location = { directory: "/fixture" }
  const dispose = await tui.setup({
    location,
    client: {
      rpc(definition: typeof UsageRpc) {
        expect(definition).toBe(UsageRpc)
        return {
          usage(input: unknown, options: { location: unknown; signal: AbortSignal }) {
            expect(input).toEqual({})
            expect(options.location).toBe(location)
            return call(input, options)
          },
        }
      },
    },
    keymap: {
      layer(create: () => Layer) {
        const layer = create()
        expect(layer.mode).toBe("global")
        command = layer.commands?.[0]
      },
    },
    ui: {
      dialog: {
        show(_render: unknown, closed: () => void) {
          onClose?.()
          onClose = closed
          dialogs++
        },
        clear() {
          onClose?.()
          onClose = undefined
        },
      },
      toast: {
        show({ message }: { message: string }) {
          errors.push(message)
        },
      },
    },
  } as unknown as Plugin.Context)
  if (!command) throw new Error("Usage command was not registered")
  return { command, dispose, dismiss: () => onClose?.(), dialogs: () => dialogs, errors }
}

test("V2 /kimi:usage loads rows from the attached server and replaces the loading dialog", async () => {
  const ui = await usageTui(async () => [{ label: "Weekly limit", used: 17, limit: 100 }])
  expect(ui.command.slash?.name).toBe("kimi:usage")
  await ui.command.run()
  expect(ui.dialogs()).toBe(2)
  expect(ui.errors).toEqual([])
})

test("V2 /kimi:usage surfaces an unavailable RPC error", async () => {
  const ui = await usageTui(async () => {
    throw { type: "unavailable", message: "Kimi login is required." }
  })
  await ui.command.run()
  expect(ui.dialogs()).toBe(1)
  expect(ui.errors).toEqual(["Kimi login is required."])
})

test("V2 /kimi:usage refuses invalid RPC rows", async () => {
  const ui = await usageTui(async () => [{ label: "Fixture", used: "17", limit: 100 }])
  await ui.command.run()
  expect(ui.dialogs()).toBe(1)
  expect(ui.errors).toEqual(["The OpenCode server returned invalid Kimi usage data."])
})

test("V2 /kimi:usage cancels its RPC when the loading dialog closes", async () => {
  const ui = await usageTui((_input, { signal }) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve([]), { once: true })
    }),
  )
  const pending = ui.command.run()
  ui.dismiss()
  await pending
  expect(ui.dialogs()).toBe(1)
  expect(ui.errors).toEqual([])
  await ui.dispose?.()
})
