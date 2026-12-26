// 묶음 후보, 제안(orch board tidy propose), 고르기(pick)를 임시 저장소와 GitHub 메모리 모델로 본다. 앞뒤의 보드 맞추기는 실제 board-sync 다.
// 설계: docs/features/board/board-morning-tidy/design.md
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { lineProblem } from "../../../../extensions/work-board/hooks/line-rules.js"
import { git, gitRepo, run, states, step, tmp, worker, type Json } from "../../tests/helpers/board-sync-world.ts"
import { applyAdd, type AddInput } from "../core/approvals.ts"
import { updateApprovals } from "../lib/board/approvals.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { memoryLock } from "../../tests/helpers/heavy-slot-world.ts"
import { repoRunner } from "../../tests/helpers/repo-git.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { withRun } from "../lib/proc.ts"
import { editCloudRecords } from "../lib/cloud/records.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { main as tidyMain } from "./board-tidy.ts"

let file: string
beforeEach(() => {
  gitRepo()
  file = join(tmp, ".orch/board.json")
  mkdirSync(join(tmp, ".orch"), { recursive: true })
})
const writeStates = () => writeFileSync(join(tmp, "state.json"), JSON.stringify(states))

const save = (...items: Json[]) => {
  writeStates()
  writeFileSync(file, JSON.stringify({ items }))
}

const bytes = () => readFileSync(file, "utf8")
const items = (): Json[] => JSON.parse(bytes()).items
const byId = (id: string) => items().find((item) => item.id === id)!
const ids = () => items().map((item) => item.id)
const change = (id: string, rest: Json) => save(...items().map((item) => (item.id === id ? { ...item, ...rest } : item)))
const stateFile = () => join(tmp, ".orch/state/board-tidy.json")
const readState = () => JSON.parse(readFileSync(stateFile(), "utf8"))
const nextDay = () => writeFileSync(stateFile(), JSON.stringify({ ...readState(), date: "2026-01-01" }))

const command = (args: string[], locks?: ReturnType<typeof memoryLock>) =>
  run([...args, "--repo", tmp, "--board", file], { command: tidyMain, locks, env: { ORCH_MACHINE_CONFIG: join(tmp, "machine.json") } })

const ok = async (args: string[]) => {
  const result = await command(args)
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return result.stdout
}

type Group = [title: string, items: string[], reason?: string]

const propose = (...groups: Group[]) => {
  writeFileSync(join(tmp, "groups.json"), JSON.stringify(groups.map(([title, list, reason]) => ({ title, items: list, reason: reason ?? "같은 화면을 고친다" }))))
  return command(["propose", join(tmp, "groups.json")])
}

const proposed = async (...groups: Group[]) => {
  const result = await propose(...groups)
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return result.stdout
}

const syncOnce = async () => {
  writeStates()
  const result = await run(["--repo", tmp, "--board", file])
  assert.equal(result.code, 0, result.stderr)
}

const liveWorktree = () => git(tmp, "worktree", "add", "-q", "-b", "wt", join(tmp, "wt"))
const working = { status: "doing", worktree: "wt", workers: [worker("impl", "wt", "d1")] }
type Line = { text: string; done: boolean }
const texts = (item: Json) => (item.details as Line[]).map((line) => line.text)
const open = (item: Json) => (item.details as Line[]).filter((line) => !line.done && /^\d/.test(line.text)).map((line) => line.text)
const plain = (list: Json[]) => list.map(({ stepAt: _stepAt, ...rest }) => rest)
const todo = (id: string, title: string, rest: Json = {}): Json => ({ id, title, status: "wait", createdAt: "2026-12-20T09:00:00+09:00", details: [step("1. 문구 고치기", false)], ...rest })

const withPr = (id: string, title: string, pr: number, rest: Json = {}): Json =>
  todo(id, title, { status: "doing", pr, stages: "merge=1", details: [step(`1. PR #${pr} 머지`, false), step("2. 화면 확인", false)], ...rest })

const exclude = (id: string, ...prs: string[]) =>
  withRun(repoRunner, () => updateFollowState(tmp, (state) => prs.forEach((pr) => setRecord(state, id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null }))))

function addCard(item: string): void {
  const card = { id: `step-${item}-1`, kind: "step", title: "확인", run: "R", terminal: null, preview: null, item, step: 1, then: null, real: null, command: null, links: [] }
  updateApprovals(tmp, (current, now) => ({ file: applyAdd(current, card as unknown as AddInput, now).file, result: null }))
}

const ISSUE = "https://github.com/jon890/fos-skills/issues/7"
const issueFile = () => join(tmp, ".orch/state/issues.json")

const linkIssue = (id: string) => {
  const at = "2026-12-21T00:00:00.000Z"
  const record = { item: id, feature: null, issue: ISSUE, token: null, state: "linked", reason: null, missing: 0, project: "none", request: null, linkedAt: at, createdAt: at, updatedAt: at }
  mkdirSync(join(tmp, ".orch/state"), { recursive: true })
  writeFileSync(issueFile(), JSON.stringify({ baseline: {}, items: { [id]: record }, closures: {} }))
}

const detached = (id: string) => JSON.parse(readFileSync(issueFile(), "utf8")).items[id].detached

test("틱 전에 이슈 칸을 비운 항목을 골라 합치면 없애기 전에 옛 이슈를 떼어 낸 것으로 남기고 알린다", async () => {
  save(todo("a", "카드 문구"), todo("b", "카드 실패 처리"))
  await ok([])
  await proposed(["로그인 카드", ["a", "b"]])
  linkIssue("b")
  const picked = await command(["pick", "1"])
  assert.equal(picked.code, 0, picked.stderr)
  assert.deepEqual(ids(), ["a"])
  assert.equal(detached("b"), true)
  assert.match(picked.stderr, /^ISSUE-DETACHED b: 보드의 이슈가 \S+\/7 에서 빈 칸으로/m)
})

test("다른 명령이 이슈 잠금을 쥔 동안 고른 묶음을 합치지 않고 기다린다", async () => {
  save(todo("a", "카드 문구"), todo("b", "카드 실패 처리"))
  await ok([])
  await proposed(["로그인 카드", ["a", "b"]])
  linkIssue("b")
  const locks = memoryLock()
  const lock = join(realpathSync(tmp), ".orch/state/handoffs/.lock")
  const release = locks.hold(lock)
  const picking = command(["pick", "1"], locks)
  let ended = false
  void picking.then(() => (ended = true))
  while (!ended && locks.waiters(lock) === 0) await sleep(5)
  assert.deepEqual([ids(), detached("b")], [["a", "b"], undefined])
  release()
  assert.equal((await picking).code, 0)
  assert.deepEqual([ids(), detached("b")], [["a"], true])
})

test("스스로 합치는 정리도 틱 전에 이슈 칸을 비운 항목의 옛 이슈를 떼어 낸 것으로 남긴다", async () => {
  states["5"] = "OPEN"
  save(...["a", "b"].map((id) => withPr(id, `카드 ${id}`, 5, { details: [step("1. PR #5 머지", false)] })))
  linkIssue("b")
  const done = await command([])
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(ids(), ["a"])
  assert.equal(detached("b"), true)
})

test("정리한 뒤 묶을 수 있는 항목의 제목과 남은 단계를 후보로 내고, 작업 중이거나 기능 폴더가 연결된 항목은 뺀다", async () => {
  liveWorktree()
  save(todo("a", "카드 문구"), todo("b", "카드 실패 처리"), todo("c", "작업 중인 일", working), todo("d", "큰 기능", { feature: "docs/features/x" }))
  const text = await ok([])
  assert.match(text, /BOARD-TIDY-CANDIDATES 2\n {2}"카드 문구"\(a\) \w+\n {5}1\. 문구 고치기\n {2}"카드 실패 처리"\(b\)/)
  assert.doesNotMatch(text.slice(text.indexOf("CANDIDATES")), /작업 중인 일|큰 기능/)
  assert.match(text, /orch board tidy propose <파일>/)
  assert.match(await ok([]), /오늘은 이미 정리했다[\s\S]*BOARD-TIDY-CANDIDATES 2/, "아직 제안하지 않았으면 다시 낸다")
})

test("제안마다 새 제목, 합칠 항목의 제목, 이유, 묶으면 달라지는 것과 질문이 보이고 보드는 바뀌지 않는다", async () => {
  states["5"] = "OPEN"
  save(todo("a", "카드 문구"), withPr("b", "카드 실패 처리", 5), todo("c", "답 받기", { details: [step("1. [wait: 디자이너] 시안 받기", false)] }))
  await ok([])
  const before = bytes()
  const text = await proposed(["로그인 카드", ["a", "b", "c"], "모두 로그인 카드를 고친다"])
  assert.match(text, /BOARD-TIDY-PROPOSE 1\n {2}1\. 로그인 카드\n {5}합칠 항목: "카드 문구"\(a\), "카드 실패 처리"\(b\), "답 받기"\(c\)\n {5}이유: 모두 로그인 카드를 고친다/)
  assert.match(text, /묶으면: 항목 3개가 하나로 줄고, 각 작업은 그 항목의 단계로 남는다\. 남은 단계 4개, 연결된 PR #5, 기다리는 것 디자이너/)
  assert.match(text, /질문: .*고르지 않은 묶음은 그대로/)
  assert.equal(bytes(), before)
})

test("제외한 PR 의 기록이 합친 항목에 잘못 걸리는 묶음은 이유를 알리고 합치지 않으며, 그 PR 의 머지는 제외하지 않은 항목에 반영된다", async () => {
  states["5"] = "OPEN"
  save(todo("a", "카드 문구"), { ...withPr("b", "카드 실패 처리", 5), details: [step("1. PR #5 머지", false)] })
  exclude("a", "5")
  await ok([])
  // 남을 항목이 제외한 PR 이 없어질 항목의 것이다
  const kept = await propose(["로그인 카드", ["a", "b"]])
  assert.equal(kept.code, 1)
  assert.match(kept.stdout, /\(a\) 에서 제외한 PR #5 가 "카드 실패 처리"\(b\) 에 연결돼 있다/)
  // 이미 제안한 묶음도 고를 때 다시 본다
  withRun(repoRunner, () => updateFollowState(tmp, (state) => void (state.prs = {})))
  await proposed(["로그인 카드", ["a", "b"]])
  exclude("a", "5")
  const picked = await command(["pick", "1"])
  assert.equal(picked.code, 1)
  assert.match(picked.stdout, /합치지 않음: .*\(a\) 에서 제외한 PR #5 가 .*\(b\) 에 연결돼 있다/)
  assert.deepEqual(ids(), ["a", "b"])
  states["5"] = "MERGED"
  for (let tick = 0; tick < 3; tick++) await syncOnce()
  assert.equal(byId("b").status, "done")
})

test("묶음의 두 항목이 함께 제외한 PR 이 있어도 합치지 않는다", async () => {
  save(todo("a", "카드 문구"), todo("b", "카드 실패 처리"))
  exclude("a", "5")
  exclude("b", "5")
  await ok([])
  const kept = await propose(["로그인 카드", ["a", "b"]])
  assert.equal(kept.code, 1)
  assert.match(kept.stdout, /\(b\) 에서 제외한 PR #5 의 기록을 옮기지 못한다/)
  assert.deepEqual(ids(), ["a", "b"])
})

test("남을 항목이 제외한 PR 이 묶음의 다른 항목과 관계없으면 합치고, 합친 뒤에도 그 PR 의 머지를 반영하지 않는다", async () => {
  states["5"] = "OPEN"
  states["6"] = "OPEN"
  save(todo("a", "카드 문구", { pr: 5 }), withPr("b", "카드 실패 처리", 6))
  exclude("a", "5")
  await ok([])
  await proposed(["로그인 카드", ["a", "b"]])
  await ok(["pick", "1"])
  assert.deepEqual(ids(), ["a"])
  states["5"] = "MERGED"
  states["6"] = "MERGED"
  for (let tick = 0; tick < 3; tick++) await syncOnce()
  assert.deepEqual(String(byId("a")["merged-pr"]), "6")
})

test("고른 묶음만 한 항목이 되고, 각 작업의 단계와 PR, 대기 조건이 남으며, 고르지 않은 묶음은 그대로다", async () => {
  states["5"] = "OPEN"
  save(
    todo("a", "카드 문구", { priority: 3 }),
    withPr("b", "카드 실패 처리", 5, { priority: 1 }),
    todo("c", "답 받기", { details: [step("1. [wait: 디자이너] 시안 받기", false)] }),
    todo("x", "문서 하나"),
    todo("y", "문서 둘"),
  )
  await ok([])
  await proposed(["문서", ["x", "y"]], ["로그인 카드", ["a", "b", "c"]])
  const others = plain([byId("x"), byId("y")])
  const text = await ok(["pick", "1"])
  assert.match(text, /BOARD-TIDY-PICK 1\n {2}합침: "카드 문구"\(a\), "카드 실패 처리"\(b\), "답 받기"\(c\) 를 "로그인 카드"\(a\) 하나로 합쳤다\. 남은 단계 4개, 연결된 PR #5/, "큰 묶음이 1번이다")
  assert.match(text, /그대로 둠: 문서[\s\S]*끝나지 않은 항목 5 -> 3/)
  assert.deepEqual(ids(), ["a", "x", "y"])
  assert.deepEqual(plain([byId("x"), byId("y")]), others)
  const merged = byId("a")
  assert.deepEqual([merged.title, merged.absorbed, merged.pr, merged.stages, merged.priority], ["로그인 카드", ["b", "c"], 5, "merge=2", 1])
  assert.deepEqual(texts(merged), [
    "합친 항목: 카드 문구",
    "합친 항목: 카드 실패 처리",
    "합친 항목: 답 받기",
    "1. 문구 고치기",
    "2. 카드 실패 처리: PR #5 머지",
    "3. 카드 실패 처리: 화면 확인",
    "4. [wait: 디자이너] 답 받기: 시안 받기",
  ])
  const again = await ok([])
  assert.match(again, /합침: a "로그인 카드"/)
  assert.doesNotMatch(again, /PROPOSE|CANDIDATES/, "답한 날에는 다시 묻지 않는다")
})

test("고르지 않은 묶음과 그 일부는 다음 날에도 제안하지 못하고, 새 항목을 더하면 제안할 수 있다", async () => {
  save(todo("a", "가"), todo("b", "나"), todo("c", "다"), todo("d", "라"))
  await ok([])
  await proposed(["묶음", ["a", "b", "c"]])
  await ok(["pick", "none"])
  assert.equal(items().length, 4)
  nextDay()
  await ok([])
  for (const list of [
    ["a", "b", "c"],
    ["a", "c"],
  ]) {
    const result = await propose(["다시", list])
    assert.equal(result.code, 1)
    assert.match(result.stdout, /제안에서 뺌: 다시\. 전에 고르지 않았거나 되돌린 묶음이다/)
  }
  await proposed(["더한 묶음", ["a", "b", "c", "d"]])
})

test("답하지 않은 제안은 그날 다시 부르거나 다음 아침에 다시 나오고, 그대로 고를 수 있다", async () => {
  save(todo("a", "가"), todo("b", "나"))
  await ok([])
  await proposed(["묶음", ["a", "b"]])
  assert.match(await ok([]), /BOARD-TIDY-PROPOSE 1\n {2}1\. 묶음/)
  nextDay()
  assert.equal((await command(["pick", "1"])).code, 1, "오늘 정리하기 전에는 고르지 못한다")
  assert.match(await ok([]), /BOARD-TIDY-PROPOSE 1[\s\S]*BOARD-TIDY-CANDIDATES 2/)
  await ok(["pick", "1"])
  assert.deepEqual(ids(), ["a"])
})

test("한 번에 큰 묶음부터 4개까지 보이고, 보이지 않은 묶음은 거절로 남지 않는다", async () => {
  save(..."abcdefghijk".split("").map((id) => todo(id, `일 ${id}`)))
  await ok([])
  const text = await proposed(["하나", ["a", "b"]], ["둘", ["c", "d"]], ["셋", ["e", "f"]], ["넷", ["g", "h"]], ["다섯", ["i", "j", "k"]])
  assert.match(text, /BOARD-TIDY-PROPOSE 4\n {2}1\. 다섯/)
  assert.match(text, /이번에는 보이지 않음: 넷/)
  await ok(["pick", "none"])
  assert.equal(readState().declined.length, 4)
  await proposed(["넷", ["g", "h"]])
})

test("둘째 묶음의 저장이 거절되면 첫 묶음도 쓰지 않아 보드 파일의 바이트가 그대로이고, 제안이 남아 다시 고를 수 있다", async () => {
  save(todo("a", "가"), todo("b", "나"), todo("c", "다"), todo("d", "라"))
  await ok([])
  await proposed(["앞", ["a", "b"]], ["뒤", ["c", "d"]])
  // 쓰기 직전마다 둘째 묶음의 항목을 고쳐 사본과 어긋나게 한다. 되풀이해도 끝내 맞지 않는다
  let count = 0
  let before = ""
  boardWriteSeam.before = () => {
    change("d", { title: `라 ${++count}` })
    before = bytes()
  }
  try {
    const result = await command(["pick", "1,2"])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /아무 묶음도 합치지 않았다/)
  } finally {
    delete boardWriteSeam.before
  }
  assert.ok(count > 1, "바뀐 보드를 다시 읽어 되풀이한다")
  assert.equal(bytes(), before)
  assert.deepEqual([readState().groups.length, readState().declined.length, readState().proposals.length], [0, 0, 2])
  await ok(["pick", "1,2"])
  assert.deepEqual(ids(), ["a", "c"])
})

// 제안을 보인 뒤 고르기 전에 항목이 바뀐 경우. b 를 바꾼다
for (const [name, happen, reason] of [
  ["worker 가 붙으면", () => change("b", working), /"나"\(b\): worker 가 작업 중이다/],
  ["클라우드에서 시작하면", () => editCloudRecords(tmp, (rows) => void rows.push(cloudRow("w", tmp, { state: "running", item: "b" }))), /"나"\(b\): 클라우드에서 작업 중이다/],
  ["항목이 끝나면", () => change("b", { status: "done" }), /"나"\(b\): 이미 끝났다/],
  ["항목이 없어지면", () => save(...items().filter((item) => item.id !== "b")), /b: 보드에 없다/],
  ["다른 PR 이 연결되면", () => change("b", { pr: 6, status: "doing" }), /끝나지 않은 PR 이 둘 이상이다/],
] as [string, () => void, RegExp][]) {
  test(`제안한 뒤 ${name} 그 묶음은 빼고 알리며, 거절로 남기지 않고 나머지 묶음은 합친다`, async () => {
    Object.assign(states, { 5: "OPEN", 6: "OPEN" })
    liveWorktree()
    save(withPr("a", "가", 5), todo("b", "나"), todo("c", "다"), todo("d", "라"))
    await ok([])
    await proposed(["앞", ["a", "b"]], ["뒤", ["c", "d"]])
    happen()
    const before = plain([byId("a")])
    const result = await command(["pick", "1,2"])
    assert.equal(result.code, 1)
    assert.match(result.stdout, /BOARD-TIDY-PICK 1[\s\S]*합치지 않음: 1\. 앞/)
    assert.match(result.stdout, reason)
    assert.deepEqual(plain([byId("a")]), before)
    assert.deepEqual(byId("c").absorbed, ["d"])
    assert.deepEqual(readState().declined, [])
  })
}

for (const [name, happen, check] of [
  ["worker 가 붙으면 합치지 않는다", () => change("b", working), () => assert.deepEqual(ids(), ["a", "b"])],
  ["승인 카드가 생기면 합치지 않는다", () => addCard("b"), () => assert.deepEqual(ids(), ["a", "b"])],
  ["없어질 항목의 PR 을 제외하면 합치지 않는다", () => exclude("b", "7"), () => assert.deepEqual(ids(), ["a", "b"])],
  [
    "단계가 더해지면 더한 단계까지 합친다",
    () => change("b", { details: [step("1. 문구 고치기", false), step("2. 새 단계", false)] }),
    () => assert.deepEqual(open(byId("a")).slice(1), ["2. 나: 문구 고치기", "3. 나: 새 단계"]),
  ],
] as [string, () => void, () => void][]) {
  test(`판정한 뒤 보드에 쓰기 직전에 ${name}`, async () => {
    liveWorktree()
    save(todo("a", "가"), todo("b", "나"))
    await ok([])
    await proposed(["묶음", ["a", "b"]])
    boardWriteSeam.before = () => {
      delete boardWriteSeam.before
      happen()
    }
    try {
      await command(["pick", "1"])
    } finally {
      delete boardWriteSeam.before
    }
    check()
  })
}

test("합친 직후 동기화가 돌아도 보드가 바뀌지 않고, 되돌리면 모든 항목과 자리가 돌아오며 같은 묶음을 다시 제안하지 못한다", async () => {
  states["5"] = "OPEN"
  save(todo("z", "앞"), withPr("b", "나", 5, { createdAt: "2026-12-21T09:00:00+09:00", details: [step("1. PR 머지", false)] }), todo("a", "가"), todo("c", "다", { details: [] }), todo("y", "뒤"))
  await syncOnce()
  await ok([])
  const before = plain(items())
  await proposed(["묶음", ["a", "b", "c"]], ["둘째", ["y", "z"]])
  await ok(["pick", "1,2"])
  assert.equal(items().length, 2)
  const merged = bytes()
  await syncOnce()
  assert.equal(bytes(), merged)
  assert.match(await ok(["undo"]), /BOARD-TIDY-UNDO 2/)
  assert.deepEqual(plain(items()), before)
  assert.equal((await propose(["다시", ["a", "b"]])).code, 1)
})

test("합친 뒤 PR 이 머지된 묶음은 되돌리지 않고 알린다", async () => {
  states["5"] = "OPEN"
  save(todo("a", "가"), withPr("b", "나", 5))
  await ok([])
  await proposed(["묶음", ["a", "b"]])
  await ok(["pick", "1"])
  states["5"] = "MERGED"
  await syncOnce()
  assert.deepEqual(open(byId("a")), ["1. 문구 고치기", "3. 나: 화면 확인"])
  const result = await command(["undo"])
  assert.equal(result.code, 1)
  assert.match(result.stdout, /그대로 둠: a "묶음": 정리한 뒤 진행이 있었다/)
  assert.deepEqual(ids(), ["a"])
})

test("보드에 쓴 뒤 끊겼어도 다음 실행이 합친 것으로 적어 되돌릴 수 있다", async () => {
  save(todo("a", "가"), todo("b", "나"))
  await ok([])
  await proposed(["묶음", ["a", "b"]])
  const asked = readState()
  await ok(["pick", "1"])
  writeFileSync(stateFile(), JSON.stringify({ ...asked, groups: [{ ...readState().groups[0], state: "writing" }] }))
  assert.match(await ok([]), /합침: a "묶음"[\s\S]*지금은 묶지 못하는 제안: 1\. 묶음/)
  assert.match(await ok(["undo"]), /BOARD-TIDY-UNDO 1/)
  assert.deepEqual(ids(), ["a", "b"])
})

// 사용자가 고른 묶음에서 허용하는 남은 일. 값이 사라지지 않고, 그 일이 남은 동안 닫히지 않는다
for (const [name, rest, check] of [
  [
    "정할 것이 남은(decide)",
    { status: "decide", progress: "A안과 B안 가운데 고르기" },
    (item: Json) => assert.deepEqual([item.status, texts(item).includes("나에서 정할 것: A안과 B안 가운데 고르기")], ["decide", true]),
  ],
  ["남은 일 줄이 있는", { details: [step("1. 고치기", false), step("남은 일: PR #9", false)] }, (item: Json) => assert.ok(texts(item).includes("남은 일: PR #9"))],
  ["번호 없는 다음 할 일이 있는", { next: [step("비용 확인", false)] }, (item: Json) => assert.deepEqual(item.next, [step("비용 확인", false)])],
] as [string, Json, (item: Json) => void][]) {
  test(`${name} 항목도 사용자가 고르면 합치고, 단계를 모두 끝내도 그 일이 남아 닫히지 않는다`, async () => {
    save(todo("a", "가"), todo("b", "나", rest))
    await ok([])
    await proposed(["묶음", ["a", "b"]])
    await ok(["pick", "1"])
    check(byId("a"))
    change("a", { details: (byId("a").details as Line[]).map((line) => (/^\d/.test(line.text) ? { ...line, done: true } : line)) })
    await syncOnce()
    nextDay()
    await ok([])
    assert.notEqual(byId("a").status, "done")
    check(byId("a"))
  })
}

// 사용자가 골라도 합치지 않는 것
for (const [name, rows, reason] of [
  ["서로 다른 열린 PR 이 둘이면", () => [withPr("a", "가", 5), withPr("b", "나", 6)], /끝나지 않은 PR 이 둘 이상이다/],
  ["이슈가 둘이면", () => [todo("a", "가", { issue: "https://github.com/a/b/issues/1" }), todo("b", "나", { issue: "https://github.com/a/b/issues/2" })], /이슈가 연결된 항목이 둘 이상/],
  ["담당자가 다르면", () => [todo("a", "가", { owner: "기획" }), todo("b", "나", { owner: "디자인" })], /담당자가 서로 다르다/],
  ["기능 폴더가 연결됐으면", () => [todo("a", "가"), todo("b", "나", { feature: "docs/features/x" })], /기능 폴더가 연결됐다/],
  ["다른 저장소에서 받은 요청이면", () => [todo("a", "가"), todo("b", "나", { "request-from": "/other" })], /다른 저장소에서 받은 요청이다/],
  [
    "PR 의 머지로 끝낼 단계를 정하지 못하면",
    () => [todo("a", "가"), withPr("b", "나", 5, { stages: undefined, details: [step("1. PR #5 머지", false), step("2. PR #5 배포", false)] })],
    /하나로 정하지 못한다/,
  ],
  [
    "PR 이 머지될 때 다른 할 일까지 끝나게 되면",
    () => [todo("a", "가", { details: [step("1. PR #5 반영 뒤 문서 고치기", false)] }), withPr("b", "나", 5)],
    /PR #5 머지로 함께 끝나는 단계가 있다: 1\. PR #5 반영 뒤 문서 고치기/,
  ],
  ["한 항목은 업무 번호만, 다른 항목은 업무 주소만 있으면", () => [todo("a", "가", { "task-ref": "P/1" }), todo("b", "나", { task: "https://t/2" })], /업무 주소가 같은지 알 수 없다/],
  ["아직 오지 않은 사건 꼬리표가 있으면", () => [todo("a", "가"), todo("b", "나", { details: [step("1. 배포 (#7 deploy)", false)] })], /사건 꼬리표가 있다/],
] as [string, () => Json[], RegExp][]) {
  test(`${name} 사용자에게 제안하지 않고 이유를 알린다`, async () => {
    Object.assign(states, { 5: "OPEN", 6: "OPEN", 7: "OPEN" })
    save(...rows())
    await ok([])
    const before = bytes()
    const result = await propose(["묶음", ["a", "b"]])
    assert.equal(result.code, 1)
    assert.match(result.stdout, reason)
    assert.equal(bytes(), before)
  })
}

for (const [name, rest] of [
  ["머지 단계가 겹쳐 빠져도", {}],
  ["단계를 모두 끝냈어도", { status: "wait", pr: undefined, stages: undefined, details: [step("1. 조사", true)], next: [{ text: "비용 확인", done: false }] }],
] as [string, Json][]) {
  test(`합쳐지는 항목의 업무 번호는 그 항목의 ${name} 사라지지 않는다`, async () => {
    states["5"] = "OPEN"
    const only = { details: [step("1. PR #5 머지", false)] }
    save(withPr("a", "가", 5, { ...only, "task-ref": "P/1" }), withPr("b", "나", 5, { ...only, "task-ref": "P/2", ...rest }))
    await ok([])
    await proposed(["묶음", ["a", "b"]])
    await ok(["pick", "1"])
    assert.equal(byId("a")["task-ref"], "P/1")
    assert.ok(texts(byId("a")).includes("합친 항목의 업무: 나 (P/2)"), JSON.stringify(byId("a")))
  })
}

test("업무 번호를 남기는 줄은 제목이 길면 제목만 줄이고 번호는 그대로 둔다", async () => {
  states["5"] = "OPEN"
  const only = { details: [step("1. PR #5 머지", false)] }
  save(withPr("a", "가", 5, { ...only, "task-ref": "P/1" }), withPr("b", "긴".repeat(90), 5, { ...only, "task-ref": "P/2" }))
  await ok([])
  await proposed(["묶음", ["a", "b"]])
  await ok(["pick", "1"])
  const line = texts(byId("a")).find((text) => text.startsWith("합친 항목의 업무:"))!
  assert.match(line, /긴… \(P\/2\)$/)
  assert.equal(lineProblem(line), null)
})

test("PR 만 같고 할 일이 다른 두 항목은 자동으로 합치지 않고 후보로 알리며, 고르면 머지 뒤에도 두 항목의 할 일이 남는다", async () => {
  states["5"] = "OPEN"
  save(withPr("a", "가", 5), withPr("b", "나", 5, { details: [step("1. 정리 PR #5 머지", false), step("2. 문서", false)] }))
  assert.match(await ok([]), /같은 일일 수 있음: "가"\(a\), "나"\(b\)\. 같은 PR #5 에 연결돼 있다/)
  assert.equal(items().length, 2)
  await proposed(["묶음", ["a", "b"]])
  await ok(["pick", "1"])
  states["5"] = "MERGED"
  await syncOnce()
  assert.deepEqual(open(byId("a")), ["2. 화면 확인", "4. 나: 문서"])
})

test("사람 없는 원격 인스턴스는 후보를 내지 않고 propose 를 거절한다", async () => {
  writeFileSync(join(tmp, "machine.json"), JSON.stringify({ machine: { unattended: true } }))
  save(todo("a", "가"), todo("b", "나"))
  assert.doesNotMatch(await ok([]), /CANDIDATES/)
  const result = await propose(["묶음", ["a", "b"]])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /사람이 없는 원격 인스턴스/)
  rmSync(join(tmp, "machine.json"))
  assert.match(await ok([]), /CANDIDATES/)
})

test("틀린 제안 파일과 없는 번호는 거절하고 아무것도 바꾸지 않는다", async () => {
  save(todo("a", "가"), todo("b", "나"), todo("c", "다"))
  assert.equal((await propose(["묶음", ["a", "b"]])).code, 1, "정리하기 전")
  await ok([])
  for (const [groups, reason] of [
    [[["", ["a", "b"]]], /title 과 reason/],
    [[["묶음", ["a"]]], /둘 이상/],
    [[["묶음", ["a", "a"]]], /서로 다른/],
    [[["묶음", ["a", "b"], ""]], /title 과 reason/],
    [[["묶음", ["a", "b"], "첫 줄\n둘째 줄"]], /title 과 reason/],
    [[["묶음", ["a", "b", 3 as unknown as string]]], /서로 다른/],
    [
      [
        ["하나", ["a", "b"]],
        ["둘", ["b", "c"]],
      ],
      /b 가 1번째 묶음에도 있다/,
    ],
  ] as [Group[], RegExp][]) {
    const result = await propose(...groups)
    assert.equal(result.code, 1)
    assert.match(result.stderr, reason)
  }
  assert.equal((await command(["propose", join(tmp, "none.json")])).code, 1)
  assert.equal((await command(["pick", "1"])).code, 1, "제안이 없다")
  assert.equal((await command(["pick"])).code, 2)
  await proposed(["묶음", ["a", "b"]])
  const before = [bytes(), readFileSync(stateFile(), "utf8")]
  for (const answer of ["2", "x", "1,,", ""]) assert.equal((await command(["pick", answer])).code, 2, answer)
  assert.deepEqual([bytes(), readFileSync(stateFile(), "utf8")], before)
})

test("모두 거절된 새 제안은 앞서 보인 제안을 지우지 않는다", async () => {
  save(todo("a", "가"), todo("b", "나"))
  await ok([])
  await proposed(["묶음", ["a", "b"]])
  assert.equal((await propose(["틀린 묶음", ["a", "없는 항목"]])).code, 1)
  await ok(["pick", "1"])
  assert.deepEqual(ids(), ["a"])
})

test("앞서 합친 항목이 든 묶음을 고르지 않으면 다음 날에도 같은 묶음을 제안하지 못한다", async () => {
  save(todo("x", "앞"), todo("a", "가"), todo("b", "나", { absorbed: ["old"] }))
  await ok([])
  await proposed(["묶음", ["a", "b"]])
  await ok(["pick", "none"])
  nextDay()
  await ok([])
  assert.match((await propose(["다시", ["a", "b"]])).stdout, /전에 고르지 않았거나 되돌린 묶음이다/)
})

test("stages 칸으로만 아는 머지 단계도 합친 항목에 옮겨, PR 이 머지되면 그 단계만 끝난다", async () => {
  states["5"] = "OPEN"
  save(todo("a", "가"), withPr("b", "나", 5, { stages: "pr=1,merge=2", details: [step("1. PR", true), step("2. 머지", false), step("3. 화면 확인", false)] }))
  await ok([])
  await proposed(["묶음", ["a", "b"]])
  await ok(["pick", "1"])
  states["5"] = "MERGED"
  await syncOnce()
  assert.deepEqual(open(byId("a")), ["1. 문구 고치기", "3. 나: 화면 확인"])
})

test("단계가 없던 항목을 합쳐 할 일이 생기면 상태도 함께 정해, 동기화 뒤에도 되돌릴 수 있다", async () => {
  save(todo("a", "가", { details: [] }), todo("b", "나", { details: [] }))
  await ok([])
  const before = plain(items())
  await proposed(["묶음", ["a", "b"]])
  await ok(["pick", "1"])
  assert.equal(byId("a").status, "doing")
  await syncOnce()
  await ok(["undo"])
  assert.deepEqual(plain(items()), before)
})
