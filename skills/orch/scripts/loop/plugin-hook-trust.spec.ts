import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import * as monitor from "./plugin-hook-trust.ts"

function fixture(t: Parameters<typeof tempDir>[1]) {
  const home = tempDir("loop-plugin-hooks-", t)
  const cache = join(home, "plugins", "cache")
  mkdirSync(cache, { recursive: true })
  let notify: ((file: string | null) => void) | undefined
  let kept = 0
  let closed = 0
  let failure: Error | null = null
  const log: string[] = []
  const trust = monitor.watchPluginHookTrust("/repo", (line) => log.push(line), {
    homes: () => [home],
    listen: (dir, changed) => {
      assert.equal(dir, cache)
      notify = changed
      return () => {
        closed++
      }
    },
    keep: (worker, cwd) => {
      assert.equal(worker.home, home)
      assert.equal(cwd, "/repo")
      kept++
      if (failure) throw failure
      return { lines: ["HOOK-TRUSTED hook"], after: { pending: [], failure: null } }
    },
  })
  t.after(trust.close)
  const change = (file = "market/plugin/local/scripts/check.ts") => {
    assert.ok(notify)
    notify(file)
  }
  return {
    trust,
    change,
    log,
    calls: () => kept,
    closed: () => closed,
    fail: (error: Error) => {
      failure = error
    },
  }
}

test("플러그인 파일이 바뀐 틱에만 훅 신뢰를 다시 기록하고 감시를 닫는다", (t) => {
  const f = fixture(t)
  f.trust.tick()
  f.change(".plugin-remove-old/entry")
  f.trust.tick()
  assert.equal(f.calls(), 0)
  f.change()
  f.change("market/plugin/local/hooks/hooks.json")
  f.trust.tick()
  f.trust.tick()
  assert.equal(f.calls(), 1)
  assert.deepEqual(f.log, ["HOOK-TRUSTED hook"])
  f.trust.close()
  assert.equal(f.closed(), 1)
})

test("신뢰를 갱신하다 실패해도 이후 틱이 돌고 같은 실패는 다시 알리지 않는다", (t) => {
  const f = fixture(t)
  f.fail(new Error("기록할 수 없다"))
  f.change()
  f.trust.tick()
  f.trust.tick()
  assert.equal(f.calls(), 1)
  f.change()
  f.trust.tick()
  assert.equal(f.calls(), 2)
  assert.match(f.log.join("\n"), /^HOOK-TRUST-FAIL .*기록할 수 없다$/u)
  assert.equal(f.log.length, 1)
})
