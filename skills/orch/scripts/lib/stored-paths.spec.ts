// 저장된 경로의 표(docs/features/orch/foreman-folder/design.md)의 줄마다, .orch 일 때 적은 기록을 폴더를 옮긴 뒤와 되돌린 뒤에 읽는다.
// 단계 하나를 통째로 돌려야 하는 줄은 그 단계의 테스트가 본다: queue.log, joins[].log(loop/steps/auto-merge.spec.ts), entries[].log(loop/steps/bot-prs.spec.ts),
// finishArgs(lib/queue/finish-launch.spec.ts), JoinEntry.reply(queue/steps/join.spec.ts), copyWorkerSpec(lib/launch/worker-spec-copy.spec.ts), Progress.lastReport(night/night-report.spec.ts)
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { cloudRow, cloudWorld, waitRow, type CloudWorld } from "../../tests/helpers/cloud-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { beforeRead, moveFolder, moveFolderBack, startFolderMove } from "../../tests/helpers/moved-folder.ts"
import { boardKey, readBoardNotices, readyFile, withBoardNotices } from "./advance/step-ready.ts"
import { recordStepLaunch } from "./advance/auto-advance.ts"
import { finishFollowup } from "./advance/followups.ts"
import { checkWaitEvents, waitEventsFile } from "./advance/wait-events.ts"
import { autoNoticeFile, notifyAuto } from "./board/board-auto-notice.ts"
import { readBoard } from "./board/board.ts"
import { boardPath } from "./board/board-file.ts"
import { relinkBoard } from "./board/board-relink.ts"
import { approvalsFile, intactSha, readApprovals } from "./board/approvals.ts"
import { refreshStore } from "./board/refresh-state.ts"
import { cleanupSettings } from "./cleanup/cleanup-settings.ts"
import { legacyHandoffRefusals, movesFile, pruneMoves, readMoves } from "./cleanup/legacy-handoff.ts"
import { countActive, noteActive, untrackedClouds } from "./cloud/gate.ts"
import { replayLock } from "./cloud/dispatch.ts"
import { cloudFile, cloudRecords, editCloudRecords } from "./cloud/records.ts"
import { ConfigError, loadConfig, readConfigFile } from "./config.ts"
import { registeredRuns, registerRun } from "./coordinator/loop.ts"
import { folderState, limitStateWait, stateWaitMs, StateUnavailable } from "./folder-place.ts"
import { savedText, saveText } from "./fs.ts"
import { launchHistory } from "./launch/launch-history.ts"
import { launchWaits } from "./launch/launch-queue.ts"
import { publishWaiting, waitingRepositories } from "./machine/launch-turn.ts"
import { readLaunch, recordLaunch, saveUndelivered, type Launch } from "./launch/launched.ts"
import { holdRelaunch, relaunchHoldAt } from "./launch/relaunch-hold.ts"
import { claimAssignment, restoreFirstInput, workAssignments } from "./launch/work-assignment.ts"
import { groupOutcome, withDetached } from "./proc.ts"
import { acquireQueueLock, releaseQueueLock } from "./queue/queue-lock.ts"
import { stateFile } from "./state-layout.ts"
import { runSpecPaths } from "./spec/spec.ts"
import { registerFrom } from "./verification/register.ts"
import { readVerification } from "./verification/store.ts"
import { FOLDER_RECORD } from "./work-folder.ts"

let world: CloudWorld
let repo = ""
beforeEach(() => {
  world = cloudWorld()
  repo = world.repo
})
afterEach(() => world.close())

const at = (name: ".orch" | ".foreman", rel: string) => join(repo, name, rel)

function put(rel: string, text = "글\n"): string {
  const path = at(".orch", rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

// read 가 내는 경로가 지금 폴더를 따라가는지 본다. .orch 로 적은 기록을 옮긴 뒤에 읽고, 되돌린 뒤에 다시 읽는다
function follows(rel: string, read: () => unknown): void {
  assert.deepEqual(read(), at(".orch", rel), "옮기기 전")
  moveFolder(repo)
  assert.deepEqual(read(), at(".foreman", rel), "옮긴 뒤")
  moveFolderBack(repo)
  assert.deepEqual(read(), at(".orch", rel), "되돌린 뒤")
}

// ---- 설정 ----

test("finish.board 와 cleanup.board: 상대 경로와 절대 경로 모두 지금 폴더의 보드를 가리킨다", () => {
  put("shared/board.json", '{"items":[]}')
  for (const value of [".orch/shared/board.json", at(".orch", "shared/board.json")]) {
    world.config({ finish: { board: value }, cleanup: { board: value } })
    follows("shared/board.json", () => boardPath(repo))
    follows("shared/board.json", () => boardPath(repo, cleanupSettings(loadConfig(repo)).board))
  }
})

test("다른 저장소의 보드를 가리키는 finish.board 는 그 저장소가 옮겨진 때를 따른다", () => {
  const other = world.addRepo("other")
  world.config({ finish: { board: join(other, ".orch/board.json") } })
  assert.equal(boardPath(repo), join(other, ".orch/board.json"))
  moveFolder(other)
  assert.equal(boardPath(repo), join(other, ".foreman/board.json"))
})

test("finish.specs_dir, cleanup.orch_dir, cleanup.previews: 설정의 옛 경로를 지금 폴더로 읽는다", () => {
  world.config({ finish: { specs_dir: at(".orch", "specs") }, cleanup: { orch_dir: at(".orch", "specs"), previews: at(".orch", "previews") } })
  follows("specs", () => loadConfig(repo).finish?.specs_dir)
  follows("specs", () => cleanupSettings(loadConfig(repo)).orch_dir)
  follows("previews", () => cleanupSettings(loadConfig(repo)).previews)
})

// ---- 띄우기 ----

test("대기 목록의 지시서와 다시 부를 인자", () => {
  const spec = put("specs/a.md")
  put("queue/launch-wait.json", JSON.stringify([waitRow("a", repo, { spec, args: ["--spec", spec] })]))
  follows("specs/a.md", () => launchWaits(repo)[0].spec)
  follows("specs/a.md", () => launchWaits(repo)[0].args[1])
})

test("대기를 등록한 루프의 작업 폴더", () => {
  put("queue/launch-wait.json", JSON.stringify([waitRow("a", repo, { originRepo: repo, originRoot: join(repo, ".orch") })]))
  assert.equal(launchWaits(repo)[0].originRoot, join(repo, ".orch"))
  moveFolder(repo)
  assert.equal(launchWaits(repo)[0].originRoot, join(repo, ".foreman"))
})

test("다른 저장소의 작업 폴더에 둔 대기는 그 폴더를 옮기고 되돌려도 등록부에 한 줄로 남고 지금 폴더를 가리킨다", () => {
  const other = world.addRepo("other")
  const head = { id: "a", registeredAt: 1 }
  const roots = () => waitingRepositories().map((row) => row.root)
  publishWaiting(other, head, 1, join(repo, ".orch"))
  moveFolder(repo)
  assert.deepEqual(roots(), [join(repo, ".foreman")])
  publishWaiting(other, head, 2, join(repo, ".foreman"))
  assert.deepEqual(roots(), [join(repo, ".foreman")])
  moveFolderBack(repo)
  assert.deepEqual(roots(), [join(repo, ".orch")])
  publishWaiting(other, null, 3, join(repo, ".orch"))
  assert.deepEqual(roots(), [])
})

// 지시서 정리는 대기 목록에 없는 지시서를 지우고, 설정이 비면 클라우드에서만 시작하는 대기를 실패로 끝낸다. 옮기는 순간에 읽어도 없는 것으로 보지 않아야 한다
for (const [name, rel, text, read, expected] of [
  ["대기 목록", "queue/launch-wait.json", () => JSON.stringify([waitRow("a", repo)]), () => launchWaits(repo).map((row) => row.id), ["a"]],
  ["설정", "config.json", () => '{"cloud":{"enabled":true}}', () => loadConfig(repo).cloud, { enabled: true }],
  ["보드", "board.json", () => '{"items":[{"id":"a","title":"글","status":"todo"}]}', () => readBoard(boardPath(repo)).map((item) => item.id), ["a"]],
] as const) {
  test(`${name}: 경로를 구한 뒤 읽기 직전에 폴더를 옮기거나 되돌려도 지금 자리에서 읽는다`, async () => {
    put(rel, text())
    assert.deepEqual(await beforeRead(at(".orch", rel), () => moveFolder(repo), read), expected)
    assert.deepEqual(await beforeRead(at(".foreman", rel), () => moveFolderBack(repo), read), expected)
  })
}

test("깨진 설정은 폴더를 옮기는 순간에 읽어도 설정이 없는 것으로 보지 않는다", async () => {
  put("config.json", "{")
  const read = () => {
    assert.throws(() => loadConfig(repo), ConfigError)
    assert.equal(readConfigFile(repo).exists, true)
  }
  for (const [name, move, back] of [
    [".orch", moveFolder, moveFolderBack],
    [".foreman", moveFolderBack, moveFolder],
  ] as const) {
    // loadConfig 와 readConfigFile 의 읽기에 하나씩 겹친다
    for (const nth of [1, 2]) {
      await beforeRead(at(name, "config.json"), () => move(repo), read, nth)
      back(repo)
    }
    move(repo)
  }
})

// 링크가 있는지를 읽은 자리가 아닌 옛 자리에서 보면, 옮긴 뒤의 끊긴 링크를 설정 없음으로 보고 기본 보드를 고친다
for (const [name, from, move] of [
  ["옮기는", ".orch", moveFolder],
  ["되돌리는", ".foreman", moveFolderBack],
] as const) {
  test(`함께 쓰는 폴더의 끊긴 설정 링크를 폴더를 ${name} 순간에 읽어도 설정 오류를 내고 기본 보드를 고치지 않는다`, async () => {
    const board = put("board.json", '{"items":[{"id":"a","title":"글","status":"doing","workers":[{"role":"impl","worktree":"wt","dispatch":"ctx_a","branch":"feat/a","pr":null,"status":"doing"}]}]}')
    const before = readFileSync(board, "utf8")
    // 읽기 직전과, 읽지 못한 뒤 링크가 있는지 보기 직전에 하나씩 겹친다
    for (const call of ["readFileSync", "lstatSync"] as const) {
      const shared = world.addRepo(`shared-${call}`)
      rmSync(join(shared, ".orch/config.json"), { force: true })
      symlinkSync("absent.json", join(shared, ".orch/config.json"))
      if (from === ".foreman") moveFolder(shared)
      process.env.ORCH_DIR = join(shared, from)
      try {
        await assert.rejects(
          beforeRead(
            join(shared, from, "config.json"),
            () => move(shared),
            async () => relinkBoard(repo, join(repo, "wt"), null, "ctx_a", "ctx_b"),
            1,
            call,
          ),
          ConfigError,
          call,
        )
      } finally {
        delete process.env.ORCH_DIR
      }
      assert.equal(readFileSync(board, "utf8"), before, call)
    }
  })
}

// 추적하는 설정만 먼저 .foreman 에 있는 저장소다. 옮기는 동안 그 파일을 .orch 로 모았다가 폴더 이름과 함께 .foreman 으로 돌려놓아, 읽는 쪽에는 같은 자리에서 없어졌다가 돌아온다
test("추적하는 설정이 옮기는 동안 없어졌다가 같은 자리로 돌아와도 설정이 없는 것으로 보지 않는다", async () => {
  const file = at(".foreman", "config.json")
  const text = '{"cloud":{"enabled":true}}'
  rmSync(at(".orch", "config.json"), { force: true })
  mkdirSync(dirname(file), { recursive: true })
  for (const read of [() => loadConfig(repo, { file }), () => readConfigFile(repo, file).value]) {
    writeFileSync(file, text)
    // 읽기 직전에 없어지고, 지금 자리를 다시 정하는 사이에 돌아온다
    const during = () => beforeRead(repo, () => writeFileSync(file, text), read, 1, "existsSync")
    assert.deepEqual(await beforeRead(file, () => rmSync(file), during), { cloud: { enabled: true } })
  }
})

test("다른 저장소의 보드가 옮겨지는 순간에도 이어 띄운 worker 의 줄을 고치고 자동 단계를 띄운 기록을 남긴다", async () => {
  const other = world.addRepo("other")
  world.config({ finish: { board: join(other, ".orch/board.json") } })
  // 경로를 정하면서 한 번, 보드가 있는지 보면서 한 번 확인한다
  for (const nth of [1, 2]) {
    const board = join(other, ".orch/board.json")
    const row = { role: "impl", worktree: "wt", dispatch: "ctx_a", branch: "feat/a", pr: null, status: "doing" }
    writeFileSync(board, JSON.stringify({ items: [{ id: "a", title: "글", status: "doing", details: ["2. [auto] 다음"], workers: [row] }] }))
    const during = <T>(work: () => T) =>
      beforeRead(
        board,
        () => moveFolder(other),
        () => world.run(work),
        nth,
        "existsSync",
      )
    assert.equal(await during(() => relinkBoard(repo, join(repo, "wt"), null, "ctx_a", "ctx_b")), null)
    assert.match(readFileSync(join(other, ".foreman/board.json"), "utf8"), /ctx_b/, `${nth}번째`)
    moveFolderBack(other)
    assert.equal(await during(() => recordStepLaunch(repo, "a", "ctx_b", "feat/a", 2)), true, `${nth}번째`)
    moveFolderBack(other)
  }
})

test("대기 목록 재시도 잠금을 쥔 사이 폴더를 옮기거나 되돌려도 잠금을 푼다", () => {
  put("queue/launch-wait.json", "[]")
  for (const [name, move] of [
    [".foreman", moveFolder],
    [".orch", moveFolderBack],
  ] as const) {
    const lock = replayLock(repo)
    const token = acquireQueueLock(lock)
    assert.ok(token, `${name} 으로 바꾸기 전`)
    move(repo)
    releaseQueueLock(lock, token)
    assert.equal(existsSync(at(name, "queue/launch-wait-replay.lock")), false, name)
  }
})

test("옮기기가 멈춰 재시도 잠금을 풀지 못했으면 같은 루프의 다음 틱이 넘겨받는다", () => {
  put("queue/launch-wait.json", "[]")
  const token = acquireQueueLock(replayLock(repo))
  assert.ok(token)
  const lock = replayLock(repo)
  const before = stateWaitMs()
  const record = startFolderMove(repo)
  limitStateWait(40)
  try {
    assert.throws(() => releaseQueueLock(lock, token), StateUnavailable)
  } finally {
    limitStateWait(before)
  }
  rmSync(dirname(record), { recursive: true })
  moveFolder(repo)
  assert.ok(existsSync(at(".foreman", "queue/launch-wait-replay.lock")))
  const next = acquireQueueLock(replayLock(repo))
  assert.ok(next)
  assert.equal(acquireQueueLock(replayLock(repo)), null, "새로 쥔 잠금은 넘겨받지 않는다")
  releaseQueueLock(replayLock(repo), next)
  assert.equal(existsSync(at(".foreman", "queue/launch-wait-replay.lock")), false)
})

test("클라우드 기록의 지시서와 되돌릴 대기 줄", () => {
  const spec = put("specs/a.md")
  editCloudRecords(repo, (rows) => void rows.push(cloudRow("a", repo, { spec, row: waitRow("a", repo, { spec, args: ["--spec", spec] }) })))
  const saved = savedText(cloudFile(repo))
  follows("specs/a.md", () => cloudRecords(repo)[0].spec)
  follows("specs/a.md", () => cloudRecords(repo)[0].row.spec)
  follows("specs/a.md", () => cloudRecords(repo)[0].row.args[1])
  assert.equal(savedText(cloudFile(repo)), saved, "읽기만 해서는 기록을 고치지 않는다")
})

test("띄운 기록과 전하지 못한 지시서, 다시 띄우기 표시, 띄운 이력", () => {
  const spec = put("specs/a.md")
  const launch = { dispatch: "ctx_a", worktree: join(world.root, "tree"), spec, branch: "feat/a" } as unknown as Launch
  recordLaunch(repo, launch)
  saveUndelivered(repo, launch, { dispatch: "ctx_b", spec } as never)
  holdRelaunch(repo, { dispatch: "ctx_a", worktree: launch.worktree, spec })
  saveText(stateFile(repo, "launch-history.jsonl"), `${JSON.stringify({ ...launch, at: "2026-12-28T00:00:00Z" })}\n`)
  follows("specs/a.md", () => readLaunch(repo, "ctx_a")?.spec)
  follows("specs/a.md", () => readLaunch(repo, "ctx_a")?.undelivered?.[0].spec)
  follows("specs/a.md", () => relaunchHoldAt(repo, launch.worktree)?.spec)
  follows("specs/a.md", () => launchHistory(repo)[0].spec)
})

test("작업 배정은 폴더를 옮긴 뒤 같은 지시서를 같은 작업으로 찾고, 키를 .orch 꼴로 적는다", async () => {
  const text = "---\nversion: 1\nkind: work\nbranch: feat/a\n---\n# 일\n"
  put("specs/a.md", text)
  const request = (spec: string) => ({ spec, text, branch: "feat/a", at: "2026-12-28T00:00:00Z", worktree: join(world.root, "tree"), task: null, previous: null, board: null }) as never
  const claimed = await claimAssignment(repo, request(at(".orch", "specs/a.md")))
  assert.ok(claimed && claimed !== "pending")
  moveFolder(repo)
  for (const name of [".orch", ".foreman"] as const) assert.equal(await claimAssignment(repo, request(at(name, "specs/a.md"))), "pending", name)
  assert.deepEqual(
    workAssignments(repo).map((row) => row.spec),
    [".orch/specs/a.md"],
  )
})

test("옛 이력의 첫 지시서와 계획은 옮긴 폴더에서 찾아 크기를 복원한다", () => {
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
  const text = "# 일\n\n담당: `src/a.ts`\n\n## 할 일\n\n1. 고친다.\n2. 본다.\n"
  put("specs/a.md", text)
  const first = {
    dispatch: "ctx_a",
    first_input: { dispatch: "ctx_a", version: 1, plan_linked: false, source: "documents", spec: { path: ".orch/specs/a.md", sha256: sha256(text) }, plan: [] },
  }
  const before = restoreFirstInput(repo, first as never)
  assert.equal(before.reason, undefined)
  moveFolder(repo)
  assert.deepEqual(restoreFirstInput(repo, first as never), before)
})

test("Orca 작업 글에 남은 옛 지시서 경로로 살아 있는 worker 의 지시서를 알아본다", () => {
  const spec = put("specs/a.md")
  world.live = [`작업 지시서: ${spec} 를 읽는다`]
  follows("specs/a.md", () => [...(world.run(() => runSpecPaths("run_a")) ?? [])][0])
})

// ---- 루프와 보드 ----

test("등록한 Run 의 지시서 폴더", () => {
  registerRun(repo, "run_a", at(".orch", "specs"))
  follows("specs", () => registeredRuns(repo)[0].specs_dir)
})

test("승인 카드의 미리보기와 그 원본을 지금 폴더에서 열고, 명령의 글자는 고치지 않는다", () => {
  const path = put("previews/a/a.html", "<p>본문</p>")
  const source = put("previews/a/a.md", "본문")
  const sha256 = createHash("sha256").update("본문").digest("hex")
  const command = `gh pr create --body-file ${source}`
  const card = { id: "a", version: 1, kind: "post", state: "open", title: "카드", run: "run_a", terminal: null, item: null, step: null, then: null, command, note: null, reason: null }
  const rest = { createdAt: "2026-12-28T00:00:00Z", closedAt: null, real: null, press: null, preview: { path, sha256: "x", source: { path: source, sha256 } } }
  saveText(approvalsFile(repo), JSON.stringify({ seq: 1, entries: [{ ...card, ...rest }] }))
  const preview = () => readApprovals(repo).entries[0].preview
  follows("previews/a/a.html", () => preview()?.path)
  follows("previews/a/a.md", () => preview()?.source?.path)
  moveFolder(repo)
  assert.notEqual(intactSha(preview()!), null)
  assert.equal(readApprovals(repo).entries[0].command, command)
})

test("보드 새로 고침은 폴더를 옮긴 뒤에도 같은 기록 폴더를 쓴다", () => {
  put("board.json", '{"items":[]}')
  const before = refreshStore(at(".orch", "board.json"), repo)
  before.init()
  before.save(before.read())
  moveFolder(repo)
  const after = refreshStore(at(".foreman", "board.json"), repo)
  assert.deepEqual([after.dir, after.lock], [before.dir, before.lock])
  assert.equal(existsSync(join(after.dir, "state.json")), true)
})

test("옮긴 저장소가 둘이어도 단계 알림 기록이 서로를 지우지 않고, 옮기기 전 기록을 이어 쓴다", () => {
  const other = world.addRepo("other")
  writeFileSync(join(other, ".orch/board.json"), "{}")
  put("board.json", "{}")
  const notice = { step: "1. 확인", mark: "auto", at: 1, again: null } as const
  const boards = [
    [repo, ".orch"],
    [other, ".orch"],
  ] as const
  for (const [one, name] of boards) withBoardNotices(one, join(one, name, "board.json"), () => ({ a: notice }))
  for (const [one] of boards) moveFolder(one)
  for (const [one] of boards) {
    withBoardNotices(one, join(one, ".foreman/board.json"), (previous) => {
      assert.deepEqual(previous, { a: notice }, one)
      return previous
    })
  }
  assert.deepEqual(Object.keys(readBoardNotices(readyFile())).sort(), [join(other, ".orch/board.json"), join(repo, ".orch/board.json")])
  assert.equal(boardKey(at(".foreman", "board.json")), boardKey(at(".orch", "board.json")))
})

test("기다리던 사건의 실패를 알린 뒤 폴더를 옮겨도 다시 알리지 않고, 함께 옮긴 다른 보드의 기록을 남긴다", async () => {
  put("board.json", JSON.stringify({ items: [{ id: "a", title: "일", status: "wait", details: [{ text: "1. [wait: 사건 deploy] 배포", done: false }] }] }))
  const other = world.addRepo("other")
  const kept = join(other, ".orch/board.json")
  writeFileSync(kept, "{}")
  world.config({ board: { wait_events: { deploy: { command: "fake", timeout_sec: 5 } } } })
  world.extra = (argv) =>
    argv.includes("repo") && argv.includes("list") ? { code: 0, stdout: JSON.stringify({ ok: true, result: { repos: [{ path: repo, kind: "git" }] } }), stderr: "", timedOut: false } : null
  mkdirSync(dirname(waitEventsFile()), { recursive: true })
  writeFileSync(waitEventsFile(), JSON.stringify({ boards: { [kept]: { "b 1. 글": "exit" } } }))
  const notices: string[] = []
  const check = () =>
    world.run(() =>
      checkWaitEvents(repo, {
        deadline: null,
        notify: (kind) => void notices.push(kind),
        log: () => {},
        group: async (_argv, opts) => ({ outcome: groupOutcome("timeout", { status: null, signal: "SIGTERM" }, opts.timeoutMs, 0), stdout: "", stderr: "" }),
      }),
    )
  await check()
  const saved = readFileSync(waitEventsFile(), "utf8")
  assert.deepEqual(notices, ["WAIT-EVENT-ERROR"])
  assert.deepEqual(Object.keys(JSON.parse(saved).boards).sort(), [kept, at(".orch", "board.json")].sort())
  moveFolder(repo)
  moveFolder(other)
  await check()
  assert.deepEqual(notices, ["WAIT-EVENT-ERROR"])
  assert.equal(readFileSync(waitEventsFile(), "utf8"), saved)
})

test("자동으로 고친 보드의 알림은 폴더를 옮긴 뒤 같은 기록을 다시 보내지 않는다", () => {
  put("board.json", JSON.stringify({ items: [{ id: "a", title: "일", status: "doing", "auto-undo": { kind: "merged", pr: "4", at: "2026-12-28T00:00:00Z" } }] }))
  const sent: string[] = []
  const notify = (name: ".orch" | ".foreman") => world.run(() => notifyAuto(repo, at(name, "board.json"), "run_a", (kind) => void sent.push(kind)))
  assert.deepEqual(notify(".orch"), ["a"])
  moveFolder(repo)
  assert.deepEqual(notify(".foreman"), [])
  assert.equal(sent.length, 1)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(autoNoticeFile(), "utf8"))), [`${at(".orch", "board.json")}#a`])
})

test("검증 등록은 폴더를 옮긴 뒤 같은 지시서를 두 번 등록하지 않는다", () => {
  put("specs/a.md")
  const register = (path: string) => world.run(() => registerFrom(repo, { branch: "feat/a", pr: null }, { source: "spec", key: path, reason: "본다" }))
  register(at(".orch", "specs/a.md"))
  const events = () => {
    const read = readVerification(repo, "feat/a")
    return read.ok ? (read.events ?? []) : []
  }
  const before = events()
  assert.equal(before.length, 1)
  assert.equal((before[0] as { key?: string }).key, at(".orch", "specs/a.md"))
  moveFolder(repo)
  for (const name of [".orch", ".foreman"] as const) register(at(name, "specs/a.md"))
  assert.deepEqual(events(), before)
})

// ---- 클라우드의 머신 기록 ----

test("컴퓨터 전체의 클라우드 자리는 옮긴 저장소도 한 줄로 세고, 옮긴 자리의 기록을 읽는다", () => {
  const other = world.addRepo("other")
  editCloudRecords(other, (rows) => void rows.push(cloudRow("a", other)))
  mkdirSync(join(process.env.ORCH_MACHINE_DIR!, "cloud/active"), { recursive: true })
  noteActive(other)
  moveFolder(other)
  const names = () => readdirSync(join(process.env.ORCH_MACHINE_DIR!, "cloud/active"))
  const [line] = names()
  world.run(() => {
    assert.deepEqual(countActive(), { ok: true, count: 1 })
    assert.deepEqual(
      untrackedClouds(repo).places.map((place) => [place.repo, place.rows.map((row) => row.id)]),
      [[other, ["a"]]],
    )
  })
  noteActive(other)
  assert.deepEqual(names(), [line])
})

test("클라우드 자리를 세는 사이 그 저장소의 폴더가 되돌려져도 저장소가 사라진 것으로 보고 줄을 지우지 않는다", async () => {
  const other = world.addRepo("other")
  editCloudRecords(other, (rows) => void rows.push(cloudRow("a", other)))
  const dir = join(process.env.ORCH_MACHINE_DIR!, "cloud/active")
  mkdirSync(dir, { recursive: true })
  noteActive(other)
  // 자리를 구하면서 한 번, 구한 자리에 폴더가 있는지 한 번 본다
  for (const nth of [1, 2]) {
    moveFolder(other)
    const count = () => world.run(countActive)
    assert.deepEqual(await beforeRead(join(other, ".foreman"), () => moveFolderBack(other), count, nth, "existsSync"), { ok: true, count: 1 }, `${nth}번째`)
    assert.equal(readdirSync(dir).length, 1, `${nth}번째`)
  }
})

test("다른 저장소가 폴더를 정하지 못하면 클라우드 자리의 줄을 지우지 않고, 어느 저장소인지와 이유를 알린다", () => {
  const other = world.addRepo("other")
  editCloudRecords(other, (rows) => void rows.push(cloudRow("a", other)))
  const dir = join(process.env.ORCH_MACHINE_DIR!, "cloud/active")
  mkdirSync(dir, { recursive: true })
  noteActive(other)
  const names = readdirSync(dir)
  const untracked = (argv: string[]) => (argv.includes("ls-files") ? { code: 0, stdout: "", stderr: "", timedOut: false as const } : null)
  world.extra = untracked
  const count = () => world.run(countActive)
  // 이동 표시를 잃은 .foreman 에 상태가 있고 .orch 는 없다
  renameSync(join(other, ".orch"), join(other, ".foreman"))
  const refused = (label: string) => {
    const blocked = count()
    assert.match(blocked.ok ? "" : blocked.reason, /셀 수 없다\(.*other\/\.orch\): .*정할 수 없다/, label)
    assert.deepEqual(readdirSync(dir), names, label)
  }
  refused("자리가 없다")
  writeFileSync(join(other, ".orch"), "")
  refused("자리가 파일이다")
  rmSync(join(other, ".orch"))
  mkdirSync(join(other, ".orch"))
  writeFileSync(join(other, ".orch/overlay.md"), "글")
  refused("자리에 추적 파일만 있고 기록은 이동 표시를 잃은 .foreman 에 있다")
  assert.deepEqual(readdirSync(join(other, ".orch")), ["overlay.md"])
  rmSync(join(other, ".orch"), { recursive: true })
  // 정리하면 다시 센다
  renameSync(join(other, ".foreman"), join(other, ".orch"))
  assert.deepEqual(count(), { ok: true, count: 1 })
})

test("저장소를 폴더째 지웠거나 다른 곳으로 옮겼으면 클라우드 자리의 옛 줄을 지우고 시작을 막지 않는다", () => {
  const other = world.addRepo("other")
  editCloudRecords(other, (rows) => void rows.push(cloudRow("a", other)))
  const dir = join(process.env.ORCH_MACHINE_DIR!, "cloud/active")
  mkdirSync(dir, { recursive: true })
  for (const move of [() => {}, () => moveFolder(other)]) {
    move()
    noteActive(other)
    assert.equal(readdirSync(dir).length, 1)
    renameSync(other, `${other}-away`)
    assert.deepEqual(world.run(countActive), { ok: true, count: 0 })
    assert.deepEqual(readdirSync(dir), [])
    renameSync(`${other}-away`, other)
  }
})

test("다른 저장소가 막혔거나 이름을 바꾸는 중이어도 자리에 적힌 폴더의 클라우드 작업을 기다리지 않고 센다", () => {
  const other = world.addRepo("other")
  editCloudRecords(other, (rows) => void rows.push(cloudRow("a", other)))
  mkdirSync(join(process.env.ORCH_MACHINE_DIR!, "cloud/active"), { recursive: true })
  noteActive(other)
  world.extra = (argv) => (argv.includes("ls-files") ? { code: 0, stdout: "", stderr: "", timedOut: false as const } : null)
  const write = (rel: string) => {
    mkdirSync(dirname(join(other, rel)), { recursive: true })
    writeFileSync(join(other, rel), "{}")
  }
  const check = (kind: string, label: string) => {
    assert.equal(
      world.run(() => folderState(other).kind),
      kind,
      label,
    )
    const started = Date.now()
    assert.deepEqual(world.run(countActive), { ok: true, count: 1 }, label)
    assert.ok(Date.now() - started < 10_000, `${label}: 이름 바꾸기를 기다리는 30초를 쓰지 않는다`)
  }
  write(".foreman/board.json")
  check("blocked", ".orch 와 도구의 자료가 든 .foreman 이 함께 있다")
  assert.deepEqual(readdirSync(join(other, ".foreman")), ["board.json"], "막힌 저장소의 다른 폴더에는 아무것도 만들지 않는다")
  rmSync(join(other, ".foreman"), { recursive: true })
  write(`.orch/${FOLDER_RECORD}`)
  check("moving", "이름을 바꾸는 중이다")
  rmSync(join(other, ".orch", FOLDER_RECORD))
  moveFolder(other)
  rmSync(join(other, ".orch"))
  write(".orch/board.json")
  check("blocked", "옮긴 뒤 .orch 가 다시 생겼다")
})

// ---- 마무리와 옛 폴더 ----

test("옛 후속 검증 항목의 pid 파일과 마무리 인자", async () => {
  const pidFile = at(".orch", "queue/log/finish-7.pid")
  const item = {
    pr: 7,
    title: "t",
    text: "x",
    merge_commit: "a",
    deploy: "success",
    added_at: "",
    notified_at: null,
    done_at: null,
    note: null,
    pid_file: pidFile,
    finish_args: ["--config", at(".orch", "config.json"), "--spec", at(".orch", "specs/a.md"), "--delete-branch"],
  }
  saveText(stateFile(repo, "followups.json"), JSON.stringify({ items: [item] }))
  moveFolder(repo)
  const launched: string[][] = []
  await withDetached(
    async (argv) => (launched.push(argv), { ok: true, pid: 1 }),
    () => world.run(() => finishFollowup(repo, 7)),
  )
  const args = launched[0]
  assert.equal(args[args.indexOf("--pid-file") + 1], at(".foreman", "queue/log/finish-7.pid"))
  assert.deepEqual(args.slice(-5), ["--config", at(".foreman", "config.json"), "--spec", at(".foreman", "specs/a.md"), "--delete-branch"])
  assert.deepEqual(readdirSync(join(repo, ".foreman/queue/log")), ["finish-7.out"])
})

test("옛 handoff 를 옮긴 대응은 폴더를 옮긴 뒤에도 남고, 옛 경로를 적은 글에 새 자리를 알린다", () => {
  const from = at(".orch", "handoff/pending/wt/a.md")
  const to = put("from-workers/pending/wt/a.md")
  saveText(movesFile(repo), JSON.stringify({ migratedAt: "2026-12-28T00:00:00Z", moves: [{ from, to }] }))
  moveFolder(repo)
  pruneMoves(repo)
  assert.deepEqual(
    readMoves(repo)?.moves.map((move) => [move.from, move.to]),
    [[at(".foreman", "handoff/pending/wt/a.md"), at(".foreman", "from-workers/pending/wt/a.md")]],
  )
  assert.deepEqual(legacyHandoffRefusals(`본문은 ${from} 에 있다`, repo), [
    `옛 handoff/ 경로다: ${at(".foreman", "handoff/pending/wt/a.md")}. 옮긴 곳: ${at(".foreman", "from-workers/pending/wt/a.md")}`,
  ])
})
