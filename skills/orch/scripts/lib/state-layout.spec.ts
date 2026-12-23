// lib/state-layout.ts 의 이름 표, 배치 판단, 상태 구간과 경로 사용처 검사를 본다. 프로세스를 띄우지 않는다.
// 구간은 orch 루트를 바로 받는 꼴({ root })로 부른다. 저장소로 부르는 길은 두 배치 비교 테스트(tests/cli/state-layouts.spec.ts)가 본다.
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { withPidTable } from "./process.ts"
import { folderOf, handOverStatePath, limitStateWait, readState, RETIRED_NAMES, STATE_FOLDERS, StateUnavailable, writeState } from "./state-layout.ts"

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")

let tmp: string
let root: string
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "state-layout-"))
  root = join(tmp, ".orch")
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const oldLayout = () => mkdirSync(join(root, "state"), { recursive: true })
function newLayout(): void {
  mkdirSync(join(root, "store"), { recursive: true })
  writeFileSync(join(root, "state"), "옮겼다\n")
}
const marks = () => (existsSync(join(root, "store-gate")) ? readdirSync(join(root, "store-gate")).filter((name) => /^\d+-/.test(name)) : [])
// 옮기는 중인 폴더. owner 는 옮기는 쪽이 쥔 잠금의 내용이다
function moving(owner: string | null): void {
  mkdirSync(join(root, "store-gate"), { recursive: true })
  writeFileSync(join(root, "store-gate", "move.json"), "{}")
  if (owner === null) return
  mkdirSync(join(root, "store-gate", "mover.lock"))
  writeFileSync(join(root, "store-gate", "mover.lock", "owner"), owner)
}
const alivePids = (...pids: number[]) => ({
  signal(pid: number) {
    if (!pids.includes(pid)) throw Object.assign(new Error("없는 pid"), { code: "ESRCH" })
  },
})

test("한 이름은 폴더 하나에만 있고, 뒤에 글자가 붙은 이름은 원래 파일의 폴더로 간다", () => {
  const names = [...Object.values(STATE_FOLDERS).flat(), ...RETIRED_NAMES] as string[]
  assert.equal(new Set(names).size, names.length)
  assert.equal(folderOf("approvals.json"), "board")
  for (const [name, folder] of [
    ["hooks.jsonl.1", "loop"],
    ["approvals.json.lock", "board"],
    ["board-unmatched.json.notify.lock", "board"],
    ["loop.json.123.tmp", "loop"],
    ["merge-queue.lock.dead-ab12", "merge"],
    ["step-ready.json", "unknown"],
    ["config-before-claude-review.json", null],
  ] as const) {
    assert.equal(folderOf(name), folder, name)
  }
})

test("옛 배치에서는 지금과 같은 state 아래 경로를 쓰고 store 를 만들지 않는다", () => {
  writeState({ root }, (state) => {
    assert.equal(state.layout, "old")
    assert.equal(state.at("loop.json"), join(root, "state", "loop.json"))
    assert.equal(state.at("launched-workers", "a.json"), join(root, "state", "launched-workers", "a.json"))
    assert.equal(state.at("gh", "logs"), join(root, "state", "gh", "logs"))
    writeFileSync(state.at("loop.json"), "{}")
  })
  assert.deepEqual(readdirSync(root).sort(), ["state", "store-gate"])
})

test("새 배치에서는 store 의 용도 폴더를 쓰고 표지 파일을 그대로 둔다", () => {
  newLayout()
  writeState({ root }, (state) => {
    assert.equal(state.layout, "new")
    assert.equal(state.at("loop.json"), join(root, "store", "loop", "loop.json"))
    assert.equal(state.at("launched-workers", "a.json"), join(root, "store", "workers", "launched-workers", "a.json"))
    assert.equal(state.at("gh", "logs"), join(root, "store", "gh", "logs"))
    writeFileSync(state.at("approvals.json"), "{}")
  })
  assert.equal(existsSync(join(root, "store", "board", "approvals.json")), true)
  assert.equal(readFileSync(join(root, "state"), "utf8"), "옮겼다\n")
})

test("표지 파일이 없는 새 배치를 만나면 표지 파일을 다시 만든다", () => {
  mkdirSync(join(root, "store"), { recursive: true })
  assert.equal(
    readState({ root }, (state) => state.layout),
    "new",
  )
  assert.equal(statSync(join(root, "state")).isFile(), true)
})

test("orch 루트가 없는 저장소의 상태를 읽어도 .orch 폴더가 생기지 않는다", () => {
  const seen = readState({ root }, (state) => ({ exists: state.exists, file: existsSync(state.at("loop.json")) }))
  assert.deepEqual(seen, { exists: false, file: false })
  assert.equal(existsSync(root), false)
  // 루트만 있고 상태가 없을 때도 만들지 않는다
  mkdirSync(root)
  readState({ root }, () => {})
  assert.deepEqual(readdirSync(root), [])
})

test("두 배치가 섞였거나 진행 기록을 잃은 폴더에서는 읽지도 쓰지도 않고 오류를 낸다", () => {
  const cases: Array<[string, () => void]> = [
    ["state 와 store 가 모두 폴더다", () => (oldLayout(), mkdirSync(join(root, "store")))],
    ["state 가 파일인데 store 가 없다", () => (mkdirSync(root), writeFileSync(join(root, "state"), ""))],
    ["state.moving 이 남았다", () => mkdirSync(join(root, "state.moving"), { recursive: true })],
    ["store.moving 이 남았다", () => mkdirSync(join(root, "store.moving"), { recursive: true })],
  ]
  for (const [name, make] of cases) {
    make()
    let called = false
    for (const open of [readState, writeState]) {
      assert.throws(
        () => open({ root }, () => void (called = true)),
        (error: Error) => error instanceof StateUnavailable && error.message.startsWith("STATE-LAYOUT "),
        name,
      )
    }
    assert.equal(called, false, name)
    assert.deepEqual(marks(), [], name)
    rmSync(root, { recursive: true })
  }
})

test("구간이 도는 동안만 사용 표시가 있고, 겹친 구간은 표시 하나를 함께 쓴다", () => {
  oldLayout()
  writeState({ root }, () => {
    assert.equal(marks().length, 1)
    assert.match(marks()[0], new RegExp(`^${process.pid}-\\d{13}-`))
    readState({ root }, () => assert.equal(marks().length, 1))
    assert.equal(marks().length, 1)
  })
  assert.deepEqual(marks(), [])
  assert.throws(
    () =>
      writeState({ root }, () => {
        throw new Error("쓰다 실패")
      }),
    /쓰다 실패/,
  )
  assert.deepEqual(marks(), [])
})

test("겹친 구간은 바깥 구간이 도는 동안 진행 기록이 생겨도 기다리지 않는다", () => {
  oldLayout()
  writeState({ root }, () => {
    moving(`${process.pid} mover`)
    readState({ root }, () => {}, { waitMs: 0 })
  })
})

test("옮기는 중이면 한도까지 기다린 뒤 STATE-MOVING 으로 끝나고 표시를 남기지 않는다", () => {
  oldLayout()
  moving("4242 mover")
  withPidTable(alivePids(4242), () => {
    assert.throws(() => readState({ root }, () => {}, { waitMs: 50 }), /^Error: STATE-MOVING .*옮기는 중/)
    limitStateWait(50)
    try {
      assert.throws(() => writeState({ root }, () => {}), /STATE-MOVING/)
    } finally {
      limitStateWait(30_000)
    }
  })
  assert.deepEqual(marks(), [])
})

test("옮기던 프로세스가 죽었으면 한도를 기다리지 않고 이어 하는 방법을 알린다", () => {
  oldLayout()
  for (const owner of ["4242 mover", null]) {
    moving(owner)
    const started = Date.now()
    withPidTable(alivePids(), () => assert.throws(() => readState({ root }, () => {}), /STATE-MOVING .*죽었다.*갱신/))
    assert.ok(Date.now() - started < 5_000)
    rmSync(join(root, "store-gate"), { recursive: true })
  }
})

test("오래 도는 명령이 시작한 뒤 배치가 바뀌면 다음 구간부터 새 위치를 쓴다", () => {
  const add = (line: string) => writeState({ root }, (state) => writeFileSync(state.at("loop.log"), line, { flag: "a" }))
  add("앞\n")
  rmSync(join(root, "state"), { recursive: true })
  newLayout()
  add("뒤\n")
  assert.equal(readFileSync(join(root, "store", "loop", "loop.log"), "utf8"), "뒤\n")
  assert.equal(statSync(join(root, "state")).isFile(), true)
})

test("상태 폴더에 쓸 권한이 없어도 읽을 수 있다", { skip: process.getuid?.() === 0 }, () => {
  oldLayout()
  writeFileSync(join(root, "state", "loop.json"), "{}")
  chmodSync(root, 0o500)
  try {
    assert.deepEqual(
      readState({ root }, (state) => JSON.parse(readFileSync(state.at("loop.json"), "utf8"))),
      {},
    )
    assert.throws(() => writeState({ root }, () => {}), { code: "EACCES" })
  } finally {
    chmodSync(root, 0o700)
  }
})

test("표에 없는 이름, 구간 밖으로 나간 경로, 비동기 콜백은 오류다", () => {
  oldLayout()
  assert.throws(() => readState({ root }, (state) => state.at("no-such.json" as never)), /상태 표에 없는 이름/)
  assert.throws(() => readState({ root }, (state) => state.at("loop.json")), /구간 밖으로/)
  assert.throws(() => readState({ root }, async () => {}), /동기여야/)
  assert.equal(handOverStatePath({ root }, "loop.log"), join(root, "state", "loop.log"))
})

// 아래는 제품 코드의 글을 훑는 검사다.

// 아직 구간으로 바꾸지 않은 파일. 용도 폴더를 하나씩 바꾸며 줄이고, 다 바꾸면 없앤다
const PENDING = new Set<string>([
  "skills/orch/hooks/night-log-morning.ts",
  "skills/orch/hooks/run-unbound.ts",
  "skills/orch/scripts/cleanup/legacy-notices.ts",
  "skills/orch/scripts/cleanup/steps/finished-state.ts",
  "skills/orch/scripts/cleanup/steps/state.ts",
  "skills/orch/scripts/doctor/gh-usage.ts",
  "skills/orch/scripts/lib/advance/followups.ts",
  "skills/orch/scripts/lib/advance/movement.ts",
  "skills/orch/scripts/lib/advance/step-checks.ts",
  "skills/orch/scripts/lib/advance/step-launches.ts",
  "skills/orch/scripts/lib/advance/step-ready.ts",
  "skills/orch/scripts/lib/board/approvals.ts",
  "skills/orch/scripts/lib/board/board-follow-state.ts",
  "skills/orch/scripts/lib/board/board-stale.ts",
  "skills/orch/scripts/lib/board/board-unmatched.ts",
  "skills/orch/scripts/lib/board/dispatch-links.ts",
  "skills/orch/scripts/lib/board/fix-hold.ts",
  "skills/orch/scripts/lib/board/issues.ts",
  "skills/orch/scripts/lib/board/task-links.ts",
  "skills/orch/scripts/lib/board-queries/board-merge-queue.ts",
  "skills/orch/scripts/lib/board-queries/board-worker-marks.ts",
  "skills/orch/scripts/lib/cleanup/legacy-handoff.ts",
  "skills/orch/scripts/lib/cleanup/verify-records.ts",
  "skills/orch/scripts/lib/config-reference-stamp.ts",
  "skills/orch/scripts/lib/coordinator/decisions.ts",
  "skills/orch/scripts/lib/coordinator/events.ts",
  "skills/orch/scripts/lib/coordinator/loop.ts",
  "skills/orch/scripts/lib/coordinator/main-guard-context.ts",
  "skills/orch/scripts/lib/coordinator/main-guard.ts",
  "skills/orch/scripts/lib/coordinator/notice-digest.ts",
  "skills/orch/scripts/lib/coordinator/open-main.ts",
  "skills/orch/scripts/lib/coordinator/requests.ts",
  "skills/orch/scripts/lib/distribution/address-notice.ts",
  "skills/orch/scripts/lib/distribution/distribute.ts",
  "skills/orch/scripts/lib/distribution/handoff-records.ts",
  "skills/orch/scripts/lib/distribution/relay-records.ts",
  "skills/orch/scripts/lib/github/gh-budget.ts",
  "skills/orch/scripts/lib/help/loop.ts",
  "skills/orch/scripts/lib/help/queue.ts",
  "skills/orch/scripts/lib/launch/launch-history.ts",
  "skills/orch/scripts/lib/launch/launched.ts",
  "skills/orch/scripts/lib/launch/relaunch-hold.ts",
  "skills/orch/scripts/lib/launch/work-assignment.ts",
  "skills/orch/scripts/lib/paths.ts",
  "skills/orch/scripts/lib/pr/conflicts.ts",
  "skills/orch/scripts/lib/pr/feature-evidence.ts",
  "skills/orch/scripts/lib/pr/pr-lookup.ts",
  "skills/orch/scripts/lib/pr/reservations.ts",
  "skills/orch/scripts/lib/queue/finish-claim.ts",
  "skills/orch/scripts/lib/queue/finish-marks.ts",
  "skills/orch/scripts/lib/queue/gate-activity.ts",
  "skills/orch/scripts/lib/queue/hook-update-limit.ts",
  "skills/orch/scripts/lib/queue/pr-claim.ts",
  "skills/orch/scripts/lib/queue/queue-turn.ts",
  "skills/orch/scripts/lib/queue/refresh.ts",
  "skills/orch/scripts/lib/records/feedback-loop.ts",
  "skills/orch/scripts/lib/records/knowledge-due.ts",
  "skills/orch/scripts/lib/records/knowledge-harvest.ts",
  "skills/orch/scripts/lib/records/knowledge-state.ts",
  "skills/orch/scripts/lib/records/night-log.ts",
  "skills/orch/scripts/lib/records/test-times.ts",
  "skills/orch/scripts/lib/review/review-outage.ts",
  "skills/orch/scripts/lib/review/review-request.ts",
  "skills/orch/scripts/lib/terminal-rebind.ts",
  "skills/orch/scripts/lib/usage/account-switches.ts",
  "skills/orch/scripts/lib/usage/closed-prs.ts",
  "skills/orch/scripts/lib/usage/codex-token-factor.ts",
  "skills/orch/scripts/lib/usage/dashboard-data.ts",
  "skills/orch/scripts/lib/usage/limit-cycles.ts",
  "skills/orch/scripts/lib/usage/routing-log.ts",
  "skills/orch/scripts/lib/verification/caller.ts",
  "skills/orch/scripts/lib/verification/holds.ts",
  "skills/orch/scripts/lib/verification/store.ts",
  "skills/orch/scripts/lib/worker/continue-worker.ts",
  "skills/orch/scripts/lib/worker/lost-workers.ts",
  "skills/orch/scripts/lib/worker/stall-retry.ts",
  "skills/orch/scripts/loop/completion-watch.ts",
  "skills/orch/scripts/loop/lifecycle.ts",
  "skills/orch/scripts/loop/self-update.ts",
  "skills/orch/scripts/loop/steps/auto-merge.ts",
  "skills/orch/scripts/loop/steps/bot-prs.ts",
  "skills/orch/scripts/loop/steps/cleanup.ts",
  "skills/orch/scripts/loop/steps/external-prs.ts",
  "skills/orch/scripts/loop/steps/heavy-slot.ts",
  "skills/orch/scripts/loop/steps/merged.ts",
  "skills/orch/scripts/loop/steps/movement.ts",
  "skills/orch/scripts/loop/steps/questions.ts",
  "skills/orch/scripts/loop/steps/queue-turns.ts",
  "skills/orch/scripts/loop/steps/refresh.ts",
  "skills/orch/scripts/loop/steps/review-request.ts",
  "skills/orch/scripts/loop/steps/stalls.ts",
  "skills/orch/scripts/loop/steps/unanswered.ts",
  "skills/orch/scripts/loop/steps/verification.ts",
  "skills/orch/scripts/loop/takeover.ts",
  "skills/orch/scripts/queue/gate.ts",
  "skills/orch/scripts/queue/merge-with-finish.ts",
  "skills/orch/scripts/queue/queue-stop.ts",
  "skills/orch/scripts/queue/steps/join.ts",
  "skills/orch/scripts/queue/steps/setup.ts",
  "skills/orch/scripts/routing/routing-report.ts",
  "skills/orch/scripts/routing/routing-tasks.ts",
  "skills/orch/scripts/session/remaining.ts",
  "skills/orch/scripts/session/report.ts",
  "skills/orch/scripts/slot/heavy-slot.ts",
  "skills/orch/scripts/slot/remote-run.ts",
  "skills/orch/scripts/spec/common-migrate.ts",
  "skills/orch/scripts/worker/resume-worker.ts",
  "scripts/docs/board-shot/demo.ts",
])

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return ["node_modules", "tests"].includes(entry.name) ? [] : sources(path)
    return /\.(ts|js|mjs)$/.test(entry.name) && !/\.(spec|test)\.ts$/.test(entry.name) ? [path] : []
  })
}

const PATH_RULES: Array<[RegExp, string]> = [
  [/\b(?:pathOf|ensure)\(\s*"(?:state|heavy-slot|hooks-state)"/, "상태 폴더 이름으로 경로를 만든다"],
  [/\bNAMES(?:\.state\b|\["(?:state|heavy-slot|hooks-state)"\])/, "상태 폴더 이름으로 경로를 만든다"],
  [/\b(?:join|resolve)\(.*"(?:state|store|store-gate)"/, "상태 폴더 이름으로 경로를 만든다"],
  [/["'`/}](?:state|store)\/(?:\$\{|[a-z])/, "상태 폴더 이름으로 경로를 만든다"],
  [/\bstateDir\b/, "상태 폴더 경로를 인자나 변수로 넘긴다"],
  [/\bas StateName\b/, "표에서 확인하지 않은 이름을 구간에 넘긴다"],
]
// 상태 폴더가 아닌 것이 규칙에 걸리는 파일과 그 까닭
const NOT_STATE: Record<string, string> = {
  "skills/orch/scripts/lib/state-layout.ts": "경로를 만드는 곳이다",
  "skills/orch/scripts/loop/plugin-auto-update.ts": "머신 폴더의 갱신 기록이다",
}
// 구간 밖으로 경로를 넘겨도 되는 파일(state-paths.md 「다른 프로세스에 경로를 넘기는 곳」)
const HAND_OVER = new Set<string>(["skills/orch/scripts/lib/state-layout.ts"])

function pathIssues(name: string, source: string): string[] {
  if (name in NOT_STATE) return []
  const found: string[] = []
  for (const [index, line] of source.split("\n").entries()) {
    // 줄 전체가 주석이면 사람이 읽는 설명이다
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue
    const broken = PATH_RULES.find(([rule]) => rule.test(line))
    if (broken) found.push(`${name}:${index + 1}: ${broken[1]}: ${line.trim()}`)
    if (/\bhandOverStatePath\b/.test(line) && !HAND_OVER.has(name)) found.push(`${name}:${index + 1}: 구간 밖으로 경로를 넘긴다`)
    for (const [, at] of line.matchAll(/\bstate\.at\("([^"]+)"/g)) if (folderOf(at) === null) found.push(`${name}:${index + 1}: 표에 없는 이름: ${at}`)
  }
  return found
}

test("제품 코드는 상태 폴더의 경로를 직접 만들지 않고, 표에 있는 이름만 구간에 넘긴다", () => {
  const files = ["skills/orch", "extensions", "modules", "scripts"].flatMap((dir) => sources(join(plugin, dir)))
  const issues = files.map((file) => relative(plugin, file)).map((name) => ({ name, found: pathIssues(name, readFileSync(join(plugin, name), "utf8")) }))
  assert.deepEqual(
    issues.filter(({ name }) => !PENDING.has(name)).flatMap(({ found }) => found),
    [],
  )
  assert.deepEqual(
    [...PENDING].filter((name) => !issues.some((entry) => entry.name === name && entry.found.length > 0)),
    [],
    "다 바꾼 파일은 PENDING 에서 뺀다",
  )
})

test("경로 검사는 직접 만든 경로, 인자로 받은 상태 폴더, 표에 없는 이름을 잡는다", () => {
  for (const line of [
    'const file = join(pathOf("state", repo), "loop.json")',
    'mkdirSync(ensure("hooks-state", repo))',
    'join(root, NAMES.state, "hooks.jsonl")',
    'join(orchDir(repo), "state", "gh")',
    'join(orchDir(repo), "state/gh/logs")',
    "const file = `${root}/state/loop.json`",
    'join(root, "store", "loop")',
    "function sweep(stateDir: string) {",
    "readState(repo, (state) => state.at(name as StateName))",
    'readState(repo, (state) => readFileSync(state.at("no-such.json")))',
    'spawn(handOverStatePath(repo, "loop.log"))',
  ]) {
    assert.equal(pathIssues("skills/orch/scripts/x.ts", line).length > 0, true, line)
  }
  for (const line of ['readState(repo, (state) => readFileSync(state.at("loop.json"), "utf8"))', '["state", "head", "json"]', 'field(row, "state")', "// 기록은 state/loop.json 에 둔다"]) {
    assert.deepEqual(pathIssues("skills/orch/scripts/x.ts", line), [], line)
  }
})
