// 새 설치본을 알아챈 루프가 느린 틱의 STALE-BUNDLE 줄도 loop.log 에 옮기지 않는지 본다.
// 틱 결과를 loop.json 에 쓰지 못한 루프가 알렸다는 표시를 잃지 않는지도 본다.
// 스펙: docs/features/orch/loop-self-update/spec.md 의 REQ1, DECISION17. 틱 자식은 테스트가 정한 함수가 대신하고 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs, { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { chain, fakeOrca, loopCall } from "../../tests/helpers/loop-inproc.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import type { Runner } from "../lib/proc.ts"
import { withInstalled } from "./lifecycle.ts"
import { heirEntry, withHeirSpawn } from "./self-update.ts"

// 프로세스 목록을 비어 있다고 답한다. 머지 큐가 없어 새 번들로 바로 넘긴다
const emptyPs =
  (refuse: Runner): Runner =>
  (argv, opts) =>
    argv[0] === "ps" && !argv.includes("-p") ? { code: 0, stdout: "", stderr: "", timedOut: false } : refuse(argv, opts)

// 디스크가 가득 찬 것처럼 이 파일의 쓰기만 실패하게 한다. 읽기는 된다
function fillable(t: TestContext, file: string): { full: boolean } {
  const disk = { full: false }
  const rename = fs.renameSync
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (disk.full && String(to) === file) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    rename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return disk
}

test("LOOP-STALE 을 쓴 뒤 끝난 느린 틱의 STALE-BUNDLE 은 옮기지 않고 다른 줄은 옮긴다", async (t) => {
  const root = tempDir("loop-stale-", t)
  const repo = join(root, "repo")
  const orch = join(root, "orch")
  const file = (...parts: string[]) => join(orch, ...parts)
  mkdirSync(join(repo, ".git"), { recursive: true })
  // 끝나지 않은 마무리가 있어 루프가 새 번들로 넘기지 않고 기다린다
  mkdirSync(file("queue"), { recursive: true })
  writeFileSync(file("queue", "finish-1.pid"), String(process.pid))
  writeFileSync(file("config.json"), JSON.stringify({ pipeline: { tick_sec: 0.05, slow_sec: 3600 } }))
  const log = () => (existsSync(file("state", "loop.log")) ? readFileSync(file("state", "loop.log"), "utf8") : "")
  const until = Date.now() + 15_000
  const seen = async (text: string) => {
    while (!log().includes(text) && Date.now() < until) await sleep(20)
  }
  const result = `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`
  const done = withInstalled(
    () => join(root, "plugins", "cache", "fos-skills", "fos-skills", "2.0.0"),
    () =>
      loopCall(["--repo", repo, "--run", "r", "--foreground"], {
        env: {
          ORCH_DIR: orch,
          ORCH_MACHINE_DIR: join(root, "machine"),
          CLAUDE_CONFIG_DIR: join(root, "cfg"),
          ORCH_PLUGIN_UPDATE_HOME: join(root, "claude"),
          ORCH_PLUGIN_UPDATE_STATE_DIR: join(root, "plugin-update-state"),
          ORCA_CLAUDE_PROFILES: join(root, "profiles"),
          CODEX_BIN: join(root, "no-codex"),
          GH: join(root, "no-gh"),
          ORCA: "orca",
          ORCH_LOOP_BOUND: '{"run":null}',
          ORCA_TERMINAL_HANDLE: undefined,
        },
        runner: chain(fakeOrca().runner, fakePs, repoGit),
        asyncRunner: async (argv, opts, sync) => sync(argv, opts),
        tick: async (args) => {
          if (!args.includes("--slow")) return { code: 0, stdout: result, stderr: "", timedOut: false }
          await seen("LOOP-STALE ")
          return { code: 0, stdout: `느린 틱의 다른 줄\n${result}`, stderr: "STALE-BUNDLE orch: 옛 번들\n", timedOut: false }
        },
      }),
  )
  await seen("느린 틱의 다른 줄")
  await sleep(100)
  rmSync(file("state", "loop-runs", "r.json"), { force: true })
  const ended = await done
  assert.equal(ended.code, 0, ended.stdout + ended.stderr)
  assert.equal(log().match(/^LOOP-STALE /gm)?.length, 1, log())
  assert.match(log(), /^느린 틱의 다른 줄$/m)
  assert.doesNotMatch(log(), /STALE-BUNDLE/)
})

test("틱 결과를 loop.json 에 쓰지 못하면 루프를 끝내지 않고, 다시 쓸 수 있을 때까지 다음 틱을 띄우지 않는다", async (t) => {
  const root = tempDir("loop-unsaved-", t)
  const repo = join(root, "repo")
  const orch = join(root, "orch")
  const loopJson = join(orch, "state", "loop.json")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(orch, { recursive: true })
  writeFileSync(join(orch, "config.json"), JSON.stringify({ pipeline: { tick_sec: 0.02 } }))
  const log = () => (existsSync(join(orch, "state", "loop.log")) ? readFileSync(join(orch, "state", "loop.log"), "utf8") : "")
  const told = () => (JSON.parse(readFileSync(loopJson, "utf8")) as { errors: Record<string, unknown> }).errors["told:conflicts"]
  const disk = fillable(t, loopJson)
  const orca = fakeOrca()
  // 틱이 시작할 때 loop.json 에서 읽는 표시
  const seen: unknown[] = []
  const done = loopCall(["--repo", repo, "--run", "r", "--foreground"], {
    env: {
      ORCH_DIR: orch,
      ORCH_LOOP_ALIVE_SEC: "0.05",
      CLAUDE_CONFIG_DIR: join(root, "cfg"),
      ORCH_PLUGIN_UPDATE_HOME: join(root, "claude"),
      ORCH_PLUGIN_UPDATE_STATE_DIR: join(root, "plugin-update-state"),
      ORCA_CLAUDE_PROFILES: join(root, "profiles"),
      CODEX_BIN: join(root, "no-codex"),
      GH: join(root, "no-gh"),
      ORCA: "orca",
      ORCH_LOOP_BOUND: '{"run":null}',
      ORCA_TERMINAL_HANDLE: undefined,
    },
    runner: chain(orca.runner, fakePs, repoGit),
    asyncRunner: async (argv, opts, sync) => sync(argv, opts),
    tick: async () => {
      seen.push(told())
      const errors = seen.length === 1 ? { "told:conflicts": "PR #7 을 알렸다" } : {}
      if (seen.length === 1) disk.full = true
      else rmSync(join(orch, "state", "loop-runs", "r.json"), { force: true })
      return { code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors })}\n`, stderr: "", timedOut: false }
    },
  })
  let ended = false
  void done.then(
    () => (ended = true),
    () => (ended = true),
  )
  const until = Date.now() + 10_000
  while (!ended && !log().includes("LOOP-UNSAVED") && Date.now() < until) await sleep(20)
  await sleep(200)
  assert.equal(ended, false, "쓰지 못해도 루프가 산다")
  assert.equal(seen.length, 1, "표시를 못 본 틱을 띄우지 않는다")
  assert.equal(told(), undefined)
  const notices = orca.sent().filter((notice) => notice.kind === "LOOP-UNSAVED")
  assert.equal(notices.length, 1, "Run 에 한 번 알린다")
  assert.match(notices[0].text, /loop\.json.*ENOSPC/)
  disk.full = false
  assert.equal((await done).code, 0)
  assert.deepEqual(seen, [undefined, "PR #7 을 알렸다"])
  assert.equal(log().match(/^LOOP-UNSAVED /gm)?.length, 1, log())
})

for (const online of [true, false])
  test(`새 버전으로 넘기기 직전에 끝난 느린 틱의 결과를 쓰지 못하면 쓸 때까지 넘기지 않는다${online ? "" : ". 알림이 실패해도 기다린다"}`, async (t) => {
    const root = tempDir("loop-handover-unsaved-", t)
    const repo = join(root, "repo")
    const orch = join(root, "orch")
    const loopJson = join(orch, "state", "loop.json")
    const bundle = join(root, "plugins", "cache", "fos-skills", "fos-skills", "2.0.0")
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(join(heirEntry(bundle), ".."), { recursive: true })
    writeFileSync(heirEntry(bundle), "")
    mkdirSync(orch, { recursive: true })
    writeFileSync(join(orch, "config.json"), JSON.stringify({ pipeline: { tick_sec: 0.02, slow_sec: 3600 } }))
    const log = () => (existsSync(join(orch, "state", "loop.log")) ? readFileSync(join(orch, "state", "loop.log"), "utf8") : "")
    const state = () => JSON.parse(readFileSync(loopJson, "utf8")) as { pid: number; errors: Record<string, unknown> }
    const until = Date.now() + 10_000
    const seen = async (text: string) => {
      while (!log().includes(text) && Date.now() < until) await sleep(10)
    }
    const disk = fillable(t, loopJson)
    const orca = fakeOrca({ send_fail: !online })
    const line = (errors: Record<string, string>) => ({ code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors })}\n`, stderr: "", timedOut: false })
    // 새 루프가 뜰 때 loop.json 에서 읽는 표시
    const inherited: unknown[] = []
    const HEIR = 900_910_077
    const done = withInstalled(
      () => bundle,
      () =>
        withHeirSpawn(
          (() => {
            inherited.push(state().errors["told:slow"])
            setTimeout(() => writeFileSync(loopJson, JSON.stringify({ ...state(), pid: HEIR })), 20)
            return Object.assign(new EventEmitter(), { pid: HEIR, unref: () => undefined })
          }) as unknown as Parameters<typeof withHeirSpawn>[0],
          () =>
            loopCall(["--repo", repo, "--run", "r", "--foreground"], {
              env: {
                ORCH_DIR: orch,
                ORCH_MACHINE_DIR: join(root, "machine"),
                ORCH_LOOP_ALIVE_SEC: "0.05",
                CLAUDE_CONFIG_DIR: join(root, "cfg"),
                ORCH_PLUGIN_UPDATE_HOME: join(root, "claude"),
                ORCH_PLUGIN_UPDATE_STATE_DIR: join(root, "plugin-update-state"),
                ORCA_CLAUDE_PROFILES: join(root, "profiles"),
                CODEX_BIN: join(root, "no-codex"),
                GH: join(root, "no-gh"),
                ORCA: "orca",
                ORCH_LOOP_BOUND: '{"run":null}',
                ORCA_TERMINAL_HANDLE: undefined,
              },
              runner: chain(orca.runner, emptyPs, fakePs, repoGit),
              asyncRunner: async (argv, opts, sync) => sync(argv, opts),
              tick: async (args) => {
                if (!args.includes("--slow")) return line({})
                await seen("LOOP-STALE ")
                // 빠른 틱의 결과를 쓰고 느린 틱을 기다리는 자리에 닿게 둔다
                await sleep(200)
                disk.full = true
                return line({ "told:slow": "PR #7 을 알렸다" })
              },
            }),
        ),
    )
    let ended = false
    void done.then(
      () => (ended = true),
      () => (ended = true),
    )
    await seen("LOOP-UNSAVED")
    await sleep(200)
    assert.equal(ended, false, "쓰지 못해도 루프가 산다")
    assert.deepEqual(inherited, [], "쓰기 전에는 넘기지 않는다")
    disk.full = false
    const result = await done
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.deepEqual(inherited, ["PR #7 을 알렸다"])
    // 실패한 전송도 호출로 남는다
    assert.equal(orca.sent().filter((notice) => notice.kind === "LOOP-UNSAVED").length, 1)
    assert.match(log(), /^LOOP-HANDOVER /m)
  })
