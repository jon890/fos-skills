import assert from "node:assert/strict"
import { test } from "node:test"
import { register } from "../hooks/register.js"

const CONFIG = "/home/me/.claude"
const DIRECTORY = "/market/fos-skills"
const CACHE = CONFIG + "/plugins/cache/fos-skills/fos-skills/0.161.0"

for (const root of [DIRECTORY, CACHE]) {
  test(`${root === DIRECTORY ? "폴더" : "캐시"} 설치본에서 새 버전을 한 번만 다시 읽도록 예약한다`, async () => {
    const hooks = new Map<string, Function>()
    const timers = new Map<number, Function[]>()
    const calls: string[] = []
    const initial = root === DIRECTORY ? "0.160.0" : "0.161.0"
    const newer = root === DIRECTORY ? "0.162.0" : "0.163.0"
    let installed = initial
    const { promise: queued, resolve: finishQueue } = Promise.withResolvers<void>()
    const addTimer = (ms: number, fn: Function) => timers.set(ms, [...(timers.get(ms) || []), fn])
    register((event, filter, handler) => {
      hooks.set(event, handler || filter)
    })
    const $ = {
      plugin: { root, name: "fos-skills" },
      session: { cwd: async () => "/repo" },
      clock: { now: async () => 0, every: addTimer, after: addTimer },
      fs: {
        exists: async () => false,
        read: async (file: string) => {
          if (file === root + "/.claude-plugin/plugin.json") {
            return JSON.stringify({ version: root === DIRECTORY ? installed : initial })
          }
          if (file === CONFIG + "/plugins/known_marketplaces.json") {
            return JSON.stringify({ "fos-skills": { source: { source: "directory", path: DIRECTORY } } })
          }
          if (file === CONFIG + "/plugins/installed_plugins.json") {
            return JSON.stringify({ plugins: { "fos-skills@fos-skills": [{ scope: "user", installPath: CACHE, version: installed }] } })
          }
          throw Error("missing")
        },
      },
      command: {
        register: async () => {},
        list: async () => [{ name: "reload-plugins", source: "builtin" }],
        run: async ({ command }: { command: string }) => {
          calls.push(command)
          await queued
        },
      },
      ui: { invalidate: () => {}, status: () => {}, panes: async () => [] },
      process: { run: async (argv: string[]) => ({ exitCode: 0, stdout: argv[0] === "sh" ? CONFIG : "", stderr: "" }) },
    }
    await hooks.get("session.start")!($, {}, (event) => event)
    await new Promise((resolve) => setImmediate(resolve))
    const tick = (ms: number) => Promise.all(timers.get(ms)!.map((fn) => fn()))

    await tick(1000)
    installed = "0.159.0"
    await tick(5000)
    assert.deepEqual(calls, [])

    installed = newer
    const first = tick(5000)
    await tick(5000)
    assert.deepEqual(calls, ["reload-plugins"])
    finishQueue()
    await first
    await tick(5000)
    assert.deepEqual(calls, ["reload-plugins"])
  })
}
