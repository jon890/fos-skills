// 오류 줄 억제(steps/errors.ts)의 지난 키 지우기와 로그에 쓰는 글의 가리기를 본다.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import type { StepContext } from "./context.ts"
import { clearLimits, dropStaleErrors, reporter, stableReason } from "./errors.ts"
import { log as writeLog, setLogFile } from "./shared.ts"

for (const source of ["queue-turn", "queue-stuck", "task-links", "pr-rows", "step-checks"])
  test(`주 Run 이 바뀌면 ${source} 의 옛 키를 지워, 그 Run 이 다시 주 Run 이 됐을 때 같은 실패를 알린다`, () => {
    const errors: Record<string, string | null> = { [`${source}@run_old`]: "읽지 못했다", [`${source}@run_new`]: "읽지 못했다", "stalls@run_old": "읽지 못했다" }
    dropStaleErrors(errors, ["run_new", "run_old"], "run_new")
    assert.deepEqual(Object.keys(errors), [`${source}@run_new`, "stalls@run_old"])
  })

test("주 Run 이 바뀌면 공유 출처의 조회 한도 기한도 지우고, Run 마다 도는 정리의 기한은 남긴다", () => {
  const at = "2026-12-24T15:42:42.659Z"
  const errors: Record<string, string | null> = { "prs-limited@run_old": at, "prs-reserved@run_old": at, "prs-limited@run_new": at, "cleanup-limited@run_old": at }
  dropStaleErrors(errors, ["run_new", "run_old"], "run_new")
  assert.deepEqual(Object.keys(errors), ["prs-limited@run_new", "cleanup-limited@run_old"])
})

test("이유를 견줄 때 시각, 개수, 커밋은 가리고 종료 코드와 HTTP 상태는 남긴다", () => {
  assert.equal(stableReason("2026-12-24T15:42:42.659Z 에 PR 12개, abc123 실패"), "# 에 PR # # 실패")
  assert.equal(stableReason("gh 가 종료 코드 1 로 끝났다: HTTP 502 (HTTP 404)"), "gh 가 종료 코드 1 로 끝났다: HTTP 502 (HTTP 404)")
})

test("열린 PR 을 읽지 못한 틱은 지난 기한만 지우고, 그 단계를 돌지 않는 느린 틱은 지우지 않는다", () => {
  const past = new Date(Date.now() - 60_000).toISOString()
  const left = new Date(Date.now() + 60_000).toISOString()
  const previous = { "ci-limited@r": past, "conflicts-limited@r": left, "external-prs-limited@r": null }
  const cleared = (kind: StepContext["kind"]) => clearLimits({ kind, primary: "r", previous } as unknown as StepContext, ["ci", "conflicts", "external-prs"])
  assert.deepEqual(cleared("fast"), { "ci-limited@r": null })
  assert.deepEqual(cleared("all"), { "ci-limited@r": null })
  assert.deepEqual(cleared("slow"), {})
})

test("오류 줄에서는 비공개 낱말을 가리고, 이전 이유와 견주는 값은 원문으로 둔다", (t) => {
  const root = tempDir("errors-step-", t)
  const before = process.env.ORCH_PRIVATE_WORDS
  const logged = join(root, "loop.log")
  const log = setLogFile(logged)
  t.after(() => {
    setLogFile(log)
    if (before === undefined) delete process.env.ORCH_PRIVATE_WORDS
    else process.env.ORCH_PRIVATE_WORDS = before
  })
  process.env.ORCH_PRIVATE_WORDS = join(root, "words.txt")
  writeFileSync(process.env.ORCH_PRIVATE_WORDS, "secretbox\n")
  const reason = "#1 의 /work/secretbox/wt 를 읽지 못했다"
  // 이전 이유와 같아 알리지 않고 로그에만 쓰는 틱이다
  const { report, errors } = reporter({ repo: root, primary: null, previous: { "auto-merge": reason } } as unknown as StepContext)
  report("auto-merge", reason, { detail: null })
  assert.equal(readFileSync(logged, "utf8"), "WATCH-ERROR auto-merge: #1 의 /work/***/wt 를 읽지 못했다\n")
  assert.deepEqual(errors, { "auto-merge": reason })
})

test("몫을 남기려고 쉰 뒤에 걸린 첫 한도는 새 한도로 보고, 쉬기 전에 적은 기한도 이어 쓰지 않는다", (t) => {
  const root = tempDir("errors-step-", t)
  const log = setLogFile(join(root, "loop.log"))
  t.after(() => setLogFile(log))
  let previous: Record<string, string | null> = { "prs-limited": new Date(Date.now() - 60_000).toISOString() }
  const tick = (why: string | null) => {
    const { report, errors } = reporter({ repo: root, primary: null, previous } as unknown as StepContext)
    report("prs", null, { limited: why === null ? null : { why } })
    previous = { ...previous, ...errors }
  }
  const past = new Date(Date.now() - 1000).toISOString()
  tick(`GH-RESERVED ${past} core: 쉰다`)
  assert.deepEqual(previous, { "prs-limited": null, "prs-reserved": past })
  tick(`RATE-LIMITED ${new Date(Date.now() + 40 * 60_000).toISOString()}`)
  assert.equal(previous["prs-reserved"], null)
  assert.ok(Date.parse(String(previous["prs-limited"])) > Date.now())
  assert.doesNotMatch(readFileSync(join(root, "loop.log"), "utf8"), /WATCH-ERROR/)
  tick(null)
  assert.equal(previous["prs-limited"], null)
})

test("쉰 이유만 있으면 한도를 나누지 않는 출처도 고장으로 알리지 않고, 다른 실패가 섞이면 알린다", (t) => {
  const root = tempDir("errors-step-", t)
  const log = setLogFile(join(root, "loop.log"))
  t.after(() => setLogFile(log))
  const until = new Date(Date.now() + 40 * 60_000).toISOString()
  const held = `gh pr view 7 가 종료 코드 1 로 끝났다: GH-RESERVED ${until} core: 쉰다`
  const { report, errors } = reporter({ repo: root, primary: "R", previous: { "done@R": `${held}; PR 이 없다` } } as unknown as StepContext)
  report("done", held, { run: "R" })
  assert.deepEqual(errors, { "done-reserved@R": until })
  assert.doesNotMatch(readFileSync(join(root, "loop.log"), "utf8"), /WATCH-ERROR/)
  report("done", `${held}; PR 이 없다`, { run: "R" })
  assert.match(readFileSync(join(root, "loop.log"), "utf8"), /WATCH-ERROR done: .*PR 이 없다/)
})

test("쉰 이유와 실제 한도가 섞이면 한도의 시각을 기한으로 적는다", (t) => {
  const root = tempDir("errors-step-", t)
  const log = setLogFile(join(root, "loop.log"))
  t.after(() => setLogFile(log))
  const [soon, later] = [10, 40].map((min) => new Date(Date.now() + min * 60_000).toISOString())
  const { report, errors } = reporter({ repo: root, primary: null, previous: {} } as unknown as StepContext)
  report("prs", null, { limited: { why: `#1: GH-RESERVED ${soon} core: 쉰다; #2: RATE-LIMITED ${later}` } })
  assert.equal(errors["prs-limited"], later)
})

test("로그 파일에는 쉰다는 같은 줄을 한 번만 남기고, 쉬는 시각이 바뀐 줄과 다른 줄은 남긴다", (t) => {
  const logged = join(tempDir("errors-step-", t), "loop.log")
  const previous = setLogFile(logged)
  t.after(() => setLogFile(previous))
  const first = "board-sync: 다시 본다: GH-RESERVED 2026-12-28T02:20:00.000Z core: 쉰다"
  const second = first.replace("02:20", "03:20")
  for (const line of [first, "BOARD-SYNC 0", first, "BOARD-SYNC 0", second, first]) writeLog(line)
  assert.deepEqual(readFileSync(logged, "utf8").trim().split("\n"), [first, "BOARD-SYNC 0", "BOARD-SYNC 0", second])
})
