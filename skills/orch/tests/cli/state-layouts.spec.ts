// 상태 파일이 옛 배치(.orch/state)에 있든 새 배치(.orch/store)에 있든 같은 명령이 같은 결과를 내는지 본다.
// 설계: docs/features/orch/state-layout/design.md 「검증 전략」의 REQ3, REQ7. 배치 판단과 구간 자체는 scripts/lib/state-layout.spec.ts 가 본다.
// 모두 임시 폴더에서 돌고 프로세스를 띄우지 않는다. 배치는 tests/helpers/state-layouts.ts 가 바꾼다.
import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { boardApprovalPath } from "../../scripts/lib/board-queries/board-approvals.ts"
import { readApprovals } from "../../scripts/lib/board/approvals.ts"
import { inheritOverride, overrideHash, RECEIPT_ENV, shareOverride } from "../../scripts/lib/coordinator/main-guard-context.ts"
import { acquireLock, releaseLock } from "../../scripts/lib/coordinator/events.ts"
import { withLongStateLock } from "../../scripts/lib/fs.ts"
import { lockRelaunch, unlockRelaunch } from "../../scripts/lib/launch/relaunch-hold.ts"
import { withOwnerLock } from "../../scripts/lib/owner-lock.ts"
import { claimFile, releaseByToken, releaseClaim, takeClaim } from "../../scripts/lib/queue/pr-claim.ts"
import { acquireQueueLock, releaseQueueLock } from "../../scripts/lib/queue/queue-lock.ts"
import { budgetGh } from "../../scripts/lib/github/gh-budget.ts"
import { withRun } from "../../scripts/lib/proc.ts"
import { limitStateWait, releaseLeftLocks, restReleasing, stateFile, type StateName } from "../../scripts/lib/state-layout.ts"
import { releaseLock as releaseLoopLock } from "../../scripts/lib/coordinator/loop-lock.ts"
import { log, setLogFile } from "../../scripts/loop/steps/shared.ts"
import { record } from "../../scripts/slot/remote-run.ts"
import { nightNotice } from "../../hooks/night-log-morning.ts"
import { runGolden } from "../fixtures/golden-run.ts"
import { runLoopOrder } from "../fixtures/loop-order-run.ts"
import { SCRIPTS, startScript } from "../helpers/entry-start.ts"
import { fakePs } from "../helpers/fake-ps.ts"
import { inProcess } from "../helpers/in-process.ts"
import { repoRunner } from "../helpers/repo-git.ts"
import { toNewLayout } from "../helpers/state-layouts.ts"

let top: string
let repo: string
let root: string
const saved = { ...process.env }
beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "state-layouts-")))
  repo = makeRepo("repo")
  root = join(repo, ".orch")
  process.env.ORCH_MACHINE_DIR = join(top, "machine")
  delete process.env.ORCH_DIR
})
afterEach(() => {
  rmSync(top, { recursive: true, force: true })
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

function makeRepo(name: string): string {
  mkdirSync(join(top, name, ".git"), { recursive: true })
  return join(top, name)
}

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

const local = <T>(work: () => T): T => withRun((argv, opts) => repoRunner(argv, opts ?? {}, () => ({ code: 1, stdout: "", stderr: "", timedOut: false })), work)

const filesOf = (dir: string): string[] =>
  (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()) : []).map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort()

test("고정 입력의 명령은 상태 파일이 새 배치에 있어도 옛 배치의 기록과 출력, 상태, gh 호출이 같다", () => runGolden(false, undefined, undefined, { newLayout: true }))

test("Run 이 둘인 틱은 새 배치에서도 로그, 결과, 바깥 호출의 순서가 기록과 같다", () => runLoopOrder(false, { newLayout: true }))

test("orch 를 쓰지 않는 저장소에서 상태를 읽는 명령과 훅을 불러도 .orch 폴더가 생기지 않는다", async () => {
  // 설치본으로 넘어가지 않고 이 체크아웃의 명령을 부른다
  const env = { ORCH_SCRIPTS_DIR: SCRIPTS, CLAUDE_CONFIG_DIR: join(top, "claude") }
  for (const args of [
    ["loop", "status"],
    ["request", "list"],
    ["night", "check"],
    ["board", "approval", "list"],
    ["paths", "state/loop.log"],
  ]) {
    const done = await inProcess(() => orch([...args, "--repo", repo], startScript), { cwd: repo, runner: repoRunner, env })
    assert.doesNotMatch(done.stderr, /명령이 없다|모르는|사용법/, `${args.join(" ")}\n${done.stderr}`)
    assert.equal(existsSync(root), false, args.join(" "))
  }
  local(() => nightNotice({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s" }))
  local(() => readApprovals(repo))
  assert.equal(existsSync(root), false)
})

test("GitHub 조회의 캐시와 기록은 배치가 바뀐 뒤 새 위치만 쓰고 잠금을 남기지 않는다", () => {
  process.env.ORCH_GH_CACHE = "1"
  let calls = 0
  const show = () => budgetGh(["pr", "list", "--json", "number,title"], repo, "same", () => ({ code: 0, stdout: String(++calls), stderr: "", timedOut: false })).stdout
  local(() => {
    assert.equal(show(), "1")
    toNewLayout(root)
    assert.equal(show(), "1", "옮긴 캐시를 읽지 않았다")
  })
  assert.ok(existsSync(join(root, "store/gh/logs")))
  assert.ok(readFileSync(join(root, "state"), "utf8"))
  assert.deepEqual(
    filesOf(join(root, "store")).filter((name) => name.endsWith(".lock")),
    [],
  )
})

test("GitHub 조회 잠금에 pid 를 쓰지 못하면 잠금을 남기지 않아 다음 조회가 기다리지 않는다", (t) => {
  process.env.ORCH_GH_CACHE = "1"
  const write = fs.writeFileSync
  let failed = 0
  const mocked = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
    if (String(args[0]).endsWith("/gh/lock/pid")) {
      failed += 1
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })
    }
    return write(...args)
  })
  syncBuiltinESMExports()
  try {
    const answer = local(() => budgetGh(["pr", "list", "--json", "number,title"], repo, "same", () => ({ code: 0, stdout: "답", stderr: "", timedOut: false })))
    assert.equal(answer.stdout, "답")
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
  assert.ok(failed > 0)
  assert.equal(existsSync(join(root, "state/gh/lock")), false)
})

test("조회하는 동안 배치가 바뀌어도 결과를 새 위치의 캐시에 넣고 잠금을 남기지 않는다", () => {
  process.env.ORCH_GH_CACHE = "1"
  let calls = 0
  const args = ["pr", "list", "--json", "number,title"]
  local(() => {
    budgetGh(args, repo, "same", () => {
      calls += 1
      toNewLayout(root)
      return { code: 0, stdout: "답", stderr: "", timedOut: false }
    })
    assert.equal(budgetGh(args, repo, "same", () => assert.fail("캐시를 읽지 않았다")).stdout, "답")
  })
  assert.equal(calls, 1)
  assert.deepEqual(
    filesOf(join(root, "store")).filter((name) => name.endsWith(".lock")),
    [],
  )
})

test("상주 루프의 로그는 배치가 바뀐 뒤 새 위치에 이어 쓴다", () => {
  mkdirSync(join(root, "state"), { recursive: true })
  const write = process.stdout.write
  process.stdout.write = (() => true) as typeof process.stdout.write
  try {
    local(() => {
      setLogFile(stateFile(repo, "loop.log"))
      log("옮기기 전")
      toNewLayout(root)
      log("옮긴 뒤")
    })
  } finally {
    process.stdout.write = write
    setLogFile(null)
  }
  assert.match(readFileSync(join(root, "store/loop/loop.log"), "utf8"), /옮기기 전\n[^\n]*옮긴 뒤\n$/)
})

test("오래 쥐는 잠금은 쥔 채 배치가 바뀌어도 다른 쪽이 잡지 못하고, 풀면 새 위치에 남지 않는다", () => {
  const file = local(() => stateFile(repo, "requests", "R1.json"))
  local(() => {
    withLongStateLock(file, () => {
      toNewLayout(root)
      assert.throws(() => withLongStateLock(file, () => assert.fail("함께 잡았다"), { waitMs: 0 }), /잡지 못했다/)
    })
    assert.equal(
      withLongStateLock(file, () => "다시 잡음", { waitMs: 0 }),
      "다시 잡음",
    )
  })
  assert.deepEqual(filesOf(join(root, "store")), [])
})

test("오래 쥐는 잠금은 일이 실패해도 풀리고, 쥔 채 죽은 쪽의 오래된 잠금은 넘겨받는다", () => {
  const file = local(() => stateFile(repo, "requests", "R1.json"))
  local(() => {
    assert.throws(
      () =>
        withLongStateLock(file, () => {
          throw new Error("일이 실패했다")
        }),
      /일이 실패했다/,
    )
    put(join(root, "state/requests/R1.json.lock"), "99999999-dead")
    assert.equal(
      withLongStateLock(file, () => "넘겨받음", { waitMs: 1_000, staleMs: 0, pollMs: 1 }),
      "넘겨받음",
    )
  })
  assert.deepEqual(
    filesOf(join(root, "state")).filter((name) => name.endsWith(".lock")),
    [],
  )
})

// 잠금을 쥔 동안 다른 프로세스가 상태를 옮기며 한도를 넘기면 구간을 열지 못해 잠금을 놓지 못한다.
// 이 프로세스는 살아 있으므로 다른 쪽이 그 잠금을 회수하지 못한다. 옮기기가 끝난 뒤 이 프로세스가 스스로 풀어야 한다.
// 옮기는 쪽은 살아 있는 부모 프로세스의 pid 로 흉내 낸다
const LIMIT_MS = 60

function startMove(): void {
  limitStateWait(LIMIT_MS)
  put(join(root, "store-gate/mover.lock/owner"), `${process.ppid} other`)
  put(join(root, "store-gate/move.json"), "{}")
}

function endMove(): void {
  limitStateWait(30_000)
  rmSync(join(root, "store-gate/move.json"))
  rmSync(join(root, "store-gate/mover.lock"), { recursive: true })
}

const lockRunner: Parameters<typeof withRun>[0] = (argv, opts) =>
  repoRunner(
    argv,
    opts ?? {},
    fakePs(() => ({ code: 1, stdout: "", stderr: "", timedOut: false })),
  )

type Held = { release: () => void }
const LOCKS: [string, () => Held | null | Promise<Held | null>][] = [
  [
    "요청과 이벤트 핸들러의 pid 잠금(acquireLock)",
    async () => {
      const lock = stateFile(repo, "hooks", "merged.lock")
      lock.write((path) => mkdirSync(dirname(path), { recursive: true }))
      return (await acquireLock(lock, 0)) ? { release: () => releaseLock(lock) } : null
    },
  ],
  [
    "머지 큐 잠금(acquireQueueLock)",
    () => {
      const lock = stateFile(repo, "merge-queue.lock")
      const token = acquireQueueLock(lock)
      return token ? { release: () => releaseQueueLock(lock, token) } : null
    },
  ],
  [
    "PR 실행권(takeClaim)",
    () => {
      const taken = takeClaim(claimFile(repo, "queue", "7"))
      return taken.kind === "taken" ? { release: () => releaseClaim(taken.claim) } : null
    },
  ],
  [
    "token 으로 놓는 PR 실행권(releaseByToken)",
    () => {
      const file = claimFile(repo, "queue", "8")
      const taken = takeClaim(file)
      return taken.kind === "taken" ? { release: () => releaseByToken(file, [taken.claim.token]) } : null
    },
  ],
  ["다시 띄우기 잠금(lockRelaunch)", () => (lockRelaunch(repo, "ctx_1") === null ? { release: () => unlockRelaunch(repo, "ctx_1") } : null)],
]

for (const [name, take] of LOCKS) {
  test(`${name}: 쥔 동안 다른 프로세스가 상태를 오래 옮겨도 놓을 때 오류가 없고, 옮기기가 끝난 뒤 바로 다시 잡는다`, async () => {
    const done = await inProcess(
      async () => {
        const held = await take()
        assert.ok(held, "처음에 잡지 못했다")
        startMove()
        held.release()
        endMove()
        const again = await take()
        assert.ok(again, "놓지 못한 자기 잠금에 막혔다")
        again.release()
        return 0
      },
      { cwd: repo, runner: lockRunner },
    )
    assert.equal(done.code, 0, done.stderr)
  })
}

for (const [name, hold] of [
  ["withOwnerLock", <T>(work: () => T) => withOwnerLock(stateFile(repo, "followups.json").beside(".lock"), work, { waitMs: 0 })],
  ["withLongStateLock", <T>(work: () => T) => withLongStateLock(stateFile(repo, "night-log.json"), work, { waitMs: 0 })],
] as const) {
  test(`${name}: 쥔 동안 다른 프로세스가 상태를 오래 옮겨도 일의 결과를 돌려주고, 옮기기가 끝난 뒤 바로 다시 잡는다`, () => {
    local(() => {
      const result = hold(() => {
        startMove()
        return "결과"
      })
      assert.equal(result, "결과")
      endMove()
      assert.equal(
        hold(() => "다시 잡음"),
        "다시 잡음",
      )
    })
  })
}

test("상주 루프가 놓지 못한 잠금은 옮기기가 끝난 뒤 이 프로세스가 상태를 처음 읽을 때 풀린다", () => {
  const lock = local(() => stateFile(repo, "loop-runs.lock"))
  put(join(root, "state/loop-runs.lock"), String(process.pid))
  startMove()
  releaseLoopLock(lock)
  endMove()
  assert.equal(
    local(() => stateFile(repo, "loop.json").read(() => existsSync(join(root, "state/loop-runs.lock")))),
    false,
  )
})

test("GitHub 조회 중 다른 프로세스가 상태를 오래 옮겨도 옮기기가 끝난 뒤의 조회는 자기 잠금을 기다리지 않는다", () => {
  process.env.ORCH_GH_CACHE = "1"
  const query = (field: string, during = () => {}) =>
    budgetGh(
      ["pr", "list", "--json", field],
      repo,
      "same",
      () => {
        during()
        return { code: 0, stdout: field, stderr: "", timedOut: false }
      },
      { lockWaitMs: 1_000 },
    ).stdout
  local(() => {
    assert.equal(query("number", startMove), "number")
    endMove()
    const started = Date.now()
    assert.equal(query("title"), "title")
    assert.ok(Date.now() - started < 900, `${Date.now() - started}ms 를 기다렸다`)
  })
  assert.equal(existsSync(join(root, "state/gh/lock")), false)
})

test("GitHub 조회가 끝났을 때 잠금이 다른 프로세스의 것이면 지우지 않는다", () => {
  process.env.ORCH_GH_CACHE = "1"
  const pid = join(root, "state/gh/lock/pid")
  const answer = local(() =>
    budgetGh(["pr", "list", "--json", "number"], repo, "same", () => {
      writeFileSync(pid, String(process.ppid))
      return { code: 0, stdout: "답", stderr: "", timedOut: false }
    }),
  )
  assert.equal(answer.stdout, "답")
  assert.equal(readFileSync(pid, "utf8"), String(process.ppid))
})

test("상태를 옮기는 동안 잠금을 여러 개 놓아도 대기 한도를 한 번만 기다리고, 끝난 뒤 모두 놓는다", () => {
  const names = ["a", "b", "c", "d", "e"]
  const files = local(() => names.map((name) => stateFile(repo, "hooks", `${name}.lock`)))
  for (const name of names) put(join(root, "state/hooks", `${name}.lock`), "")
  startMove()
  const started = Date.now()
  for (const file of files) file.release((path) => rmSync(path))
  const waited = Date.now() - started
  assert.ok(waited >= LIMIT_MS && waited < LIMIT_MS * 3, `${waited}ms 를 기다렸다`)
  assert.equal(releaseLeftLocks(), true)
  endMove()
  assert.equal(releaseLeftLocks(), false)
  assert.deepEqual(readdirSync(join(root, "state/hooks")), [])
})

test("머지 큐가 오래 기다리는 동안 상태 옮기기가 끝나면 30초 안에 놓지 못한 잠금을 놓는다", async () => {
  const lock = join(root, "state/hooks/a.lock")
  put(lock, "")
  startMove()
  local(() => stateFile(repo, "hooks", "a.lock")).release((path) => rmSync(path))
  const rests: [number, boolean][] = []
  await restReleasing(100_000, async (ms) => {
    rests.push([ms, existsSync(lock)])
    if (rests.length === 2) endMove()
  })
  assert.deepEqual(rests, [
    [30_000, true],
    [30_000, true],
    [40_000, false],
  ])
})

// 메인 우회 영수증. 부모가 남긴 표시를 자식이 받는 것처럼 pid 를 바꾼다
const TOKEN = "a".repeat(64)
const RECEIPT = "1-abc.json"

function receipt(): void {
  put(join(root, "state/launched-workers/not-main", RECEIPT), JSON.stringify({ repo, notified: true, main_run: "main", caller_run: "other", reason: "긴급", receipt_hash: overrideHash(TOKEN) }))
}

const fromParent = (marker: object) => (process.env[RECEIPT_ENV] = JSON.stringify({ token: TOKEN, command: "queue merge", pid: 1, ...marker }))

test("절대경로만 넘기는 옛 버전 부모의 우회 영수증을 새 버전 자식이 배치가 바뀐 뒤에도 이어받는다", () => {
  receipt()
  const file = join(root, "state/launched-workers/not-main", RECEIPT)
  fromParent({ file })
  assert.deepEqual(
    local(() => inheritOverride(repo, "queue run", undefined)),
    { main: "main", reason: "긴급" },
  )
  toNewLayout(root)
  fromParent({ file })
  assert.deepEqual(
    local(() => inheritOverride(repo, "queue run", undefined)),
    { main: "main", reason: "긴급" },
  )
})

test("새 버전 부모는 옛 버전 자식이 읽는 절대경로와 새 버전 자식이 읽는 이름을 함께 넘긴다", () => {
  receipt()
  local(() => shareOverride(repo, RECEIPT, TOKEN, "queue merge"))
  const marker = JSON.parse(process.env[RECEIPT_ENV]!)
  assert.equal(marker.file, join(root, "state/launched-workers/not-main", RECEIPT))
  toNewLayout(root)
  fromParent({ file: marker.file, name: marker.name })
  assert.deepEqual(
    local(() => inheritOverride(repo, "queue run", undefined)),
    { main: "main", reason: "긴급" },
  )
})

test("ORCH_DIR 을 쓰는 저장소의 원격 실행 기록은 기본 .orch 의 배치를 따로 따른다", () => {
  process.env.ORCH_DIR = join(repo, "custom")
  mkdirSync(join(repo, "custom/state"), { recursive: true })
  const row = (command: string) => ({ at: "2026-12-24T00:00:00Z", repo, worktree: repo, host: "h", hostname: "h", command, result: "ok" }) as unknown as Parameters<typeof record>[1]
  local(() => {
    record(repo, row("하나"))
    toNewLayout(root)
    record(repo, row("둘"))
    // 이 루트의 배치는 그대로다
    assert.equal(String(stateFile(repo, "loop.log")), join(repo, "custom/state/loop.log"))
  })
  const file = filesOf(join(root, "store")).find((name) => name.endsWith("remote-runs.jsonl"))!
  assert.deepEqual(
    readFileSync(join(root, "store", file), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).command),
    ["하나", "둘"],
  )
  assert.deepEqual(filesOf(join(repo, "custom")), [])
})

test("보드를 함께 쓰는 저장소는 보드가 있는 저장소의 배치에서 승인 파일을 찾는다", async () => {
  const owner = makeRepo("owner")
  put(join(owner, ".orch/board.json"), JSON.stringify({ items: [] }))
  put(join(owner, ".orch/state/approvals.json"), JSON.stringify({ seq: 1, entries: [] }))
  put(join(root, "config.json"), JSON.stringify({ finish: { board: join(owner, ".orch/board.json") } }))
  mkdirSync(join(root, "state"))
  toNewLayout(join(owner, ".orch"))
  await inProcess(
    () => {
      assert.equal(boardApprovalPath(repo), join(owner, ".orch/store/board/approvals.json"))
      assert.equal(readApprovals(repo).seq, 1)
      return 0
    },
    { cwd: repo, runner: repoRunner },
  )
})

test("두 배치에 같은 이름이 함께 있으면 합쳐 읽지 않고 멈춘다", () => {
  const name: StateName = "loop.json"
  put(join(root, "state", name), '{"from":"old"}')
  put(join(root, "store/loop", name), '{"from":"new"}')
  assert.throws(() => local(() => stateFile(repo, name).read((file) => readFileSync(file, "utf8"))), /STATE-LAYOUT/)
})
