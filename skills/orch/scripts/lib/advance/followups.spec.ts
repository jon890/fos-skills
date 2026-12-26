// lib/advance/followups.ts 의 목록 파일, 루프 확인(followupTick), 보드 반영을 임시 저장소로 본다. gh 와 Orca 에는 닿지 않는다.
// 프로세스를 띄우지 않는다. 저장소는 `.git` 폴더 하나이고, 저장소 위치를 묻는 git 은 테스트마다 repoGit 이 lib/proc 의 run 과 gitExec 자리에서 답한다
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test as nodeTest } from "node:test"
import type { TestContext } from "node:test"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { tagFirst } from "../../../tests/helpers/tag-first-git.ts"
import { withOutside } from "../github/outside.ts"
import { withRun, type Runner } from "../proc.ts"
import { markDone, upsertFollowup } from "../../core/followups.ts"
import type { Followup } from "../../core/followups.ts"
import { boardWriteSeam } from "../board/board-file.ts"
import { setRecord, updateFollowState } from "../board/board-follow-state.ts"
import { OwnerLockBusy, withOwnerLock } from "../owner-lock.ts"
import { deployedNow, followupDone, followupsFile, followupTick, peekFollowups, updateFollowups, updateWithBoard } from "./followups.ts"

delete process.env.ORCH_DIR

const refuse: Runner = (argv) => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

const answerGit = repoGit(refuse)

// 테스트 몸통을 가짜 git 안에서 부른다. 저장소 위치 밖의 명령은 예외로 테스트를 실패시킨다
function test(name: string, body: (t: TestContext) => unknown): void {
  nodeTest(name, (t) =>
    withGitExec(
      (args, opts) => answerGit(["git", ...args], { cwd: opts.cwd }),
      () => withRun(answerGit, () => body(t)),
    ),
  )
}

// 끝난 항목은 DONE_KEEP_DAYS 가 지나면 지워지므로, 고정 날짜를 쓰면 그날이 지난 뒤 테스트가 깨진다. 한 시간 전으로 둔다
const AT = new Date(Date.now() - 60 * 60 * 1000).toISOString()

function repo(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "followups-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // git init 대신 .git 폴더 하나로 저장소를 만든다. 저장소 위치를 묻는 git 은 repoGit 이 답한다
  mkdirSync(join(dir, ".git"))
  return dir
}

function add(dir: string, pr: number, deploy: Followup["deploy"]): void {
  updateFollowups(dir, (items) => ({ items: upsertFollowup(items, { pr, title: `제목 ${pr}`, text: `smoke ${pr}`, merge_commit: "b".repeat(40), deploy }, AT).items, value: null }))
}

type Sent = { run: string; text: string }

function notifier(sent: Sent[], ok = true) {
  return (run: string, text: string) => {
    sent.push({ run, text })
    return ok ? { ok: true as const } : { ok: false as const, error: "offline" }
  }
}

test("목록 파일이 없으면 배포도 알림도 보지 않는다", (t) => {
  const dir = repo(t)
  const sent: Sent[] = []
  const got = followupTick(dir, {
    deploy: { workflow: "deploy.yml", branch: "main" },
    run: "run_1",
    notify: notifier(sent),
    deployed: () => {
      throw new Error("부르면 안 된다")
    },
  })
  assert.deepEqual(got, { deployed: [], notified: [], error: null })
  assert.equal(sent.length, 0)
  assert.equal(existsSync(String(followupsFile(dir))), false)
})

for (const [name, suffix] of [
  ["목록이 깨졌으면", ""],
  ["다른 명령이 깨진 목록을 옮겨 두었으면", ".broken-2026-12-20T00-00-00-000Z"],
])
  test(`${name} 할 일이 없다고 보지 않고 틱마다 던지며, 되살리면 알린다`, (t) => {
    const dir = repo(t)
    add(dir, 787, "success")
    const file = String(followupsFile(dir))
    const saved = readFileSync(file, "utf8")
    rmSync(file)
    writeFileSync(`${file}${suffix}`, "{")
    const sent: Sent[] = []
    const tick = () => followupTick(dir, { deploy: { workflow: "deploy.yml", branch: "main" }, run: "run_1", notify: notifier(sent), now: () => AT, deployed: () => true })
    for (let n = 0; n < 2; n++) {
      assert.throws(tick, /후속 검증 파일.*followups\.json/)
      assert.equal(readFileSync(`${file}${suffix}`, "utf8"), "{", "기록을 옮기거나 고치지 않는다")
    }
    assert.equal(sent.length, 0)
    rmSync(`${file}${suffix}`)
    writeFileSync(file, saved)
    assert.deepEqual(tick().notified, [787])
  })

test("배포를 확인한 항목을 한 번 묶어 알리고 다음 틱에는 되풀이하지 않는다", (t) => {
  const dir = repo(t)
  add(dir, 787, "success")
  add(dir, 789, "none")
  add(dir, 793, "timeout")
  const sent: Sent[] = []
  const deps = { deploy: null, run: "run_1", notify: notifier(sent), now: () => AT }
  const first = followupTick(dir, deps)
  assert.deepEqual(first.notified, [787, 789])
  assert.equal(sent.length, 1)
  assert.equal(sent[0].run, "run_1")
  assert.match(sent[0].text, /^배포 뒤 할 일 2건/)
  assert.doesNotMatch(sent[0].text, /#793/)
  const second = followupTick(dir, deps)
  assert.deepEqual(second.notified, [])
  assert.equal(sent.length, 1)
})

test("배포 설정이 있으면 확인하지 못한 항목의 배포를 다시 보고, 성공한 것만 알린다", (t) => {
  const dir = repo(t)
  add(dir, 793, "timeout")
  add(dir, 794, "failure")
  const sent: Sent[] = []
  const got = followupTick(dir, {
    deploy: { workflow: "deploy.yml", branch: "main" },
    run: "run_1",
    notify: notifier(sent),
    now: () => AT,
    deployed: (merge) => merge === "b".repeat(40) && sent.length === 0,
  })
  assert.deepEqual(got.deployed, [793, 794])
  assert.deepEqual(got.notified, [793, 794])
  assert.deepEqual(
    peekFollowups(dir).map((item) => item.deploy),
    ["success", "success"],
  )
})

test("배포 설정이 없으면 확인하지 못한 항목을 다시 보지 않고 알리지도 않는다", (t) => {
  const dir = repo(t)
  add(dir, 793, "timeout")
  const sent: Sent[] = []
  const got = followupTick(dir, { deploy: null, run: "run_1", notify: notifier(sent), deployed: () => true })
  assert.deepEqual(got, { deployed: [], notified: [], error: null })
  assert.equal(sent.length, 0)
})

test("보내지 못하면 알림 기록을 남기지 않아 다음 틱이 다시 보낸다. Run 이 없으면 보내지 않는다", (t) => {
  const dir = repo(t)
  add(dir, 787, "success")
  const sent: Sent[] = []
  assert.equal(followupTick(dir, { deploy: null, run: null, notify: notifier(sent) }).notified.length, 0)
  assert.equal(sent.length, 0)
  const failed = followupTick(dir, { deploy: null, run: "run_1", notify: notifier(sent, false) })
  assert.equal(failed.error, "offline")
  assert.equal(peekFollowups(dir)[0].notified_at, null)
  assert.deepEqual(followupTick(dir, { deploy: null, run: "run_1", notify: notifier(sent) }).notified, [787])
})

test("끝낸 PR 만 후속 검증을 끝난 것으로 본다", (t) => {
  const dir = repo(t)
  add(dir, 787, "success")
  assert.equal(followupDone(dir, 787), false)
  updateFollowups(dir, (items) => ({ items: markDone(items, 787, AT, null).items, value: null }))
  assert.equal(followupDone(dir, "787"), true)
  assert.equal(followupDone(dir, 788), false)
})

test("보드 파일이 있으면 followup-<PR> 항목을 wait 로 만들고 끝내면 done 으로 바꾼다. 없으면 건너뛴다", (t) => {
  const dir = repo(t)
  add(dir, 787, "success")
  const same = (items: Followup[]) => ({ items, value: null })
  assert.equal(updateWithBoard(dir, 787, same).board, "보드 없음")
  const board = join(dir, ".orch", "board.json")
  mkdirSync(join(dir, ".orch"), { recursive: true })
  writeFileSync(board, JSON.stringify({ items: [] }))
  assert.equal(updateWithBoard(dir, 787, same).board, "보드 followup-787 wait")
  let saved = JSON.parse(readFileSync(board, "utf8")).items.find((one: { id: string }) => one.id === "followup-787")
  assert.equal(saved.status, "wait")
  assert.equal(saved.title, "배포 뒤 확인 #787 제목 787")
  assert.match(JSON.stringify(saved.details), /smoke 787/)
  // 보드는 같은 잠금 안에서 방금 쓴 목록의 값을 따른다
  assert.equal(updateWithBoard(dir, 787, (items) => ({ items: markDone(items, 787, AT, null).items, value: null })).board, "보드 followup-787 done")
  saved = JSON.parse(readFileSync(board, "utf8")).items.find((one: { id: string }) => one.id === "followup-787")
  assert.equal(saved.status, "done")
  assert.equal(updateWithBoard(dir, 1, same).board, "항목 없음")
})

// 대기를 쓰는 쪽의 보드 쓰기가 오래 멈추고 잠금의 수정 시각이 30초를 넘어도, 끝냄은 그 쓰기가 끝난 뒤에 보드를 쓴다(PR 558 리뷰의 재현 순서).
// 두 쓰기의 겹침은 운영체제가 맡는다고 보고, 순서를 지키는 판단 둘을 이 프로세스에서 본다.
//   보드 반영은 목록 잠금을 쥔 채로 일어난다. 그래서 다른 쓰기는 반영이 끝날 때까지 들어오지 못한다
//   쥔 쪽이 살아 있으면 잠금의 수정 시각이 31초 전이어도 다른 잡기는 넘겨받지 않고 잠금 대기로 끝난다(lib/owner-lock.ts)
// 보드 쓰기 직전 자리(boardWriteSeam)에서 쓰는 상태를 기록하고, 대기 쓰기 동안 다른 잡기를 시도한다
test("늦게 끝난 대기 쓰기가 끝냄을 덮지 않는다", (t) => {
  const dir = repo(t)
  add(dir, 787, "success")
  const board = join(dir, ".orch", "board.json")
  mkdirSync(join(dir, ".orch"), { recursive: true })
  writeFileSync(board, JSON.stringify({ items: [] }))
  const log: string[] = []
  const lock = `${String(followupsFile(dir))}.lock`
  let contended: unknown = null
  boardWriteSeam.before = (_file, plan) => {
    const status = Array.isArray(plan) ? plan[0]?.status : null
    if (status === "wait") {
      // 반영하는 동안 목록 잠금은 이 프로세스가 쥐고 있다
      assert.match(readFileSync(join(lock, "owner"), "utf8"), new RegExp(`^${process.pid} `))
      const old = new Date(Date.now() - 31_000)
      utimesSync(lock, old, old)
      utimesSync(join(lock, "owner"), old, old)
      try {
        withOwnerLock(lock, () => log.push("겹친 쓰기"), { waitMs: 0 })
      } catch (error) {
        contended = error
      }
    }
    log.push(String(status))
  }
  t.after(() => {
    delete boardWriteSeam.before
  })
  updateWithBoard(dir, 787, (items) => ({ items, value: null }), { file: board })
  assert.ok(contended instanceof OwnerLockBusy, "오래된 잠금이어도 쥔 쪽이 살아 있으면 넘겨받지 않는다")
  const done = updateWithBoard(dir, 787, (items) => ({ items: markDone(items, 787, AT, null).items, value: null }), { file: board })
  assert.equal(done.board, "보드 followup-787 done")
  assert.deepEqual(log, ["wait", "done"])
  assert.equal(JSON.parse(readFileSync(board, "utf8")).items[0].status, "done")
})

for (const [name, suffix] of [
  ["목록이 깨졌으면", ""],
  ["옮겨 둔 깨진 목록이 있으면", ".broken-2026-12-20T00-00-00-000Z"],
])
  test(`${name} 쓰는 쪽도 빈 목록으로 다시 시작하지 않고 던지며 파일을 그대로 둔다`, (t) => {
    const dir = repo(t)
    const file = String(followupsFile(dir))
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(`${file}${suffix}`, "{")
    let changed = 0
    const change = (items: Followup[]) => ({ items: [...items], value: ++changed })
    assert.throws(() => updateFollowups(dir, change), /후속 검증 파일.*followups\.json/)
    assert.throws(() => updateWithBoard(dir, 787, change), /후속 검증 파일.*followups\.json/)
    assert.equal(changed, 0)
    assert.equal(followupDone(dir, 787), false)
    // 잠금도 놓는다
    assert.deepEqual(
      readdirSync(join(file, "..")).filter((one) => one.startsWith("followups.json")),
      [`followups.json${suffix}`],
    )
    assert.equal(readFileSync(`${file}${suffix}`, "utf8"), "{")
  })

test("확인이 붙은 할 일은 알리지 않되, 항목이 제외한 PR 을 기다리는 확인이면 알린다", (t) => {
  const dir = repo(t)
  const item = (id: string, pr: number) => ({
    id,
    status: "wait",
    details: [`1. [wait] 배포 뒤 확인 (PR ${pr}) · 화면 확인`],
    checks: [{ step: 1, run: "gh pr view 1", expect: "x", pr: String(pr), attachedAt: AT }],
  })
  mkdirSync(join(dir, ".orch"))
  writeFileSync(join(dir, ".orch", "board.json"), JSON.stringify({ items: [item("a", 12), item("b", 13)] }))
  updateFollowups(dir, (items) => ({
    items: [
      [12, "a"],
      [13, "b"],
    ].reduce(
      (all, [pr, board_item]) => upsertFollowup(all, { pr: Number(pr), title: "t", text: "x", merge_commit: "b".repeat(40), deploy: "success", board_item: String(board_item) }, AT).items,
      items,
    ),
    value: null,
  }))
  const tick = () => followupTick(dir, { deploy: null, run: "run_1", notify: notifier([]) }).notified
  assert.deepEqual(tick(), [])
  updateFollowState(dir, (state) => setRecord(state, "a", "12", { state: "ignored", mergedAt: "", stages: [], notified: null }))
  assert.deepEqual(tick(), [12])
})

test("배포 브랜치와 이름이 같은 태그가 있어도 배포를 확인하고, 받지 못하면 배포됐다고 보지 않는다", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "followups-deploy-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = new MemoryGit()
  const sh = (cwd: string, ...args: string[]): string => {
    const done = git.run(args, { cwd })
    assert.equal(done.code, 0, done.stderr)
    return done.stdout.trim()
  }
  const [origin, dev, dir] = ["origin.git", "dev", "repo"].map((name) => join(root, name))
  sh(root, "init", "-q", "--bare", "-b", "main", origin)
  sh(root, "clone", "-q", origin, dev)
  sh(dev, "commit", "-q", "--allow-empty", "-m", "init")
  sh(dev, "push", "-q", "origin", "HEAD:refs/heads/main")
  sh(dev, "push", "-q", "origin", "HEAD:refs/tags/main")
  sh(root, "clone", "-q", origin, dir)
  sh(dev, "commit", "-q", "--allow-empty", "-m", "merge")
  sh(dev, "push", "-q", "origin", "HEAD:refs/heads/main")
  const merge = sh(dev, "rev-parse", "HEAD")
  tagFirst(t, git, "main")
  const stdout = JSON.stringify([{ headSha: merge, status: "completed", conclusion: "success" }])
  const deployed = (offline: boolean) =>
    withRun(
      (argv, opts = {}) => (offline && argv.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: unable to access", timedOut: false } : git.run(argv.slice(1), { cwd: opts.cwd })),
      () => withOutside({ deployRuns: () => ({ code: 0, stdout, stderr: "", timedOut: false }) }, () => deployedNow(dir, merge, { workflow: "deploy.yml", branch: "main" }, { runs: null })),
    )
  assert.equal(deployed(true), false)
  assert.equal(deployed(false), true)
  assert.equal(sh(dir, "rev-parse", "refs/remotes/origin/main"), merge)
})
