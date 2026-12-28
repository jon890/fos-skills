// orch board answer 와 mark, show 의 줄 번호를 진입점(bin/orch.ts)의 main 으로 본다. 준비 도구는 board-edit-world.ts 에 있다.
// 답을 기록한 뒤 끊긴 경우는 boardWriteSeam 으로 보드를 쓰기 직전에 예외를 던져 만든다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, test } from "node:test"
import { SESSION_ENV } from "../../../../scripts/run-tests.ts"
import { main as entry } from "../../bin/orch.ts"
import { repo, file, save, item, config, inEntry } from "../../tests/helpers/board-edit-world.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { nightDate, parseRecord } from "../lib/records/night-log.ts"

for (const key of Object.keys(process.env)) if (SESSION_ENV.test(key)) delete process.env[key]
afterEach(() => {
  delete boardWriteSeam.before
})

// 진입점을 부르는 도우미는 파일마다 둔다. scripts/test-runner/check-subcommand-tests.ts 가 같은 파일 안의 호출만 하위 명령 확인으로 센다
async function orch(args: string[]) {
  const result = await inEntry((start) => entry(["board", ...args], start))
  assert.deepEqual(result.spawned, [])
  return result
}

async function ok(args: string[], output: string) {
  const result = await orch(args)
  assert.equal(result.code, 0, result.out + result.err)
  assert.equal(result.out, output + "\n")
}

type Row = { id: string; status: string; details?: { text: string; done: boolean }[]; next?: { text: string; done: boolean }[] }
const items = (): Row[] => JSON.parse(readFileSync(file, "utf8")).items
const ids = () => items().map((one) => one.id)
const recordFile = () => join(repo, ".orch", "night-log", `${nightDate(new Date())}.md`)

function handled(): string[] {
  if (!existsSync(recordFile())) return []
  const parsed = parseRecord(readFileSync(recordFile(), "utf8"), nightDate(new Date()))
  assert.ok(parsed.ok)
  return parsed.record.handled.map(({ text }) => text)
}

const Q1 = "night-decide-2026-12-26-aaaaaaaaaaaa"
const Q2 = "night-decide-2026-12-26-bbbbbbbbbbbb"
const line = (text: string, done = false) => ({ text, done })
const question = (id: string, ...next: string[]) => ({ id, status: "decide", title: `아침에 물을 것: ${next[0]}`, next: next.map((text) => line(text)) })

test("아침 질문에 답하면 오늘 기록에 답을 남기고 항목을 지운다", async () => {
  save([question(Q1, "1. 공개 범위를 넓힐까"), item()])
  await ok(["answer", Q1, "--text", "넓히지\n않는다"], `BOARD-ANSWER ${Q1} 1 deleted`)
  assert.deepEqual(ids(), ["x"])
  assert.deepEqual(handled(), [`사용자 답: 넓히지 않는다 (항목 ${Q1}: 1. 공개 범위를 넓힐까)`])
  // 지우기 전 보드는 사본에 남는다
  assert.ok(readFileSync(`${file}.bak`, "utf8").includes(Q1))
})

test("줄을 고르면 그 줄만 끝내고, 남은 질문까지 답해야 지운다. 참고 줄은 막지 않는다", async () => {
  save([question(Q1, "1. 색을 정한다", "2. 글꼴을 정한다", "참고: 배경")])
  const first = await orch(["answer", Q1, "2", "--text", "고딕"])
  assert.equal(first.code, 0, first.err)
  assert.match(first.out, new RegExp(`^BOARD-ANSWER ${Q1} 2 status=decide left=2\\. 다음: .*orch board set ${Q1} doing`))
  assert.deepEqual(
    items()[0].next!.map((one) => one.done),
    [false, true, false],
  )
  await ok(["answer", Q1, "1", "--text", "파랑"], `BOARD-ANSWER ${Q1} 1 deleted`)
  assert.deepEqual(ids(), [])
  assert.deepEqual(handled(), [`사용자 답: 고딕 (항목 ${Q1}: 2. 글꼴을 정한다)`, `사용자 답: 파랑 (항목 ${Q1}: 1. 색을 정한다)`])
})

test("화면에 보이는 번호로 고른다. 번호 없는 줄은 L 번호이고 단계 번호와 줄 번호가 달라도 섞이지 않는다", async () => {
  save([item({ status: "decide", details: [line("배경 설명"), line("3. 구현"), line("5. 색을 정한다")], next: [line("1. 글꼴을 정한다")] })])
  await ok(["show", "x"], "BOARD x decide 0/2\nL1 배경 설명\n3. 구현\n5. 색을 정한다\nL4 1. 글꼴을 정한다")
  assert.match((await orch(["answer", "x", "3", "L4", "--text", "고딕"])).out, /^BOARD-ANSWER x 3,L4 status=decide left=2\. 다음: /)
  assert.deepEqual(
    items()[0].details!.map((one) => one.done),
    [false, true, false],
  )
  assert.equal(items()[0].next![0].done, true)
  const missing = await orch(["answer", "x", "1", "--text", "고딕"])
  assert.equal(missing.code, 1)
  assert.match(missing.out, /^BOARD-ANSWER-REFUSED x: 1 줄이 없다\. 있는 줄: L1 3 5 L4\n$/)
})

test("번호가 겹친 단계는 L 번호로 고르게 거절하고, 거절한 답은 기록하지 않는다", async () => {
  save([item({ status: "decide", details: [line("1. 색"), line("1. 글꼴")] })])
  const before = readFileSync(file, "utf8")
  const refused = await orch(["answer", "x", "1", "--text", "답"])
  assert.equal(refused.code, 1)
  assert.match(refused.out, /둘 이상이다\. L 번호로 고른다: L1 1\. 색 \| L2 1\. 글꼴/)
  assert.equal(readFileSync(file, "utf8"), before)
  assert.deepEqual(handled(), [])
  assert.match((await orch(["answer", "x", "L2", "--text", "답"])).out, /^BOARD-ANSWER x 1 status=decide left=1/)
  assert.deepEqual(
    items()[0].details!.map((one) => one.done),
    [false, true],
  )
})

test("작업 항목은 줄이 모두 끝나도 지우지 않는다", async () => {
  // 작업이 붙은 night-decide 항목과 자동 단계가 든 항목도 작업 항목이다
  const work = [
    item({ details: [line("1. 구현", true), line("2. 색을 정한다")] }),
    item({ id: "task", status: "decide", details: [line("색을 정한다")] }),
    { ...question(Q1, "1. 색을 정한다"), workers: [{ role: "impl", dispatch: "d1", worktree: "w", branch: null, pr: null, status: "working", at: "2026-12-26T00:00:00+09:00", endedAt: null }] },
    question(Q2, "1. 색을 정한다", "2. [auto] 구현"),
  ]
  save(work)
  const result = await orch(["answer", "x", "2", "task", Q1, Q2, "1", "2", "--text", "파랑"])
  assert.equal(result.code, 0, result.out + result.err)
  assert.deepEqual(result.out.trim().split("\n"), [
    "BOARD-ANSWER x 2 status=doing left=0",
    "BOARD-ANSWER task L1 status=done left=0",
    `BOARD-ANSWER ${Q1} 1 status=done left=0`,
    `BOARD-ANSWER ${Q2} 1,2 status=done left=0`,
  ])
  assert.deepEqual(ids(), ["x", "task", Q1, Q2])
})

test("작업 항목에서 줄을 주지 않으면 하나뿐인 줄이나 하나뿐인 [ask] 줄에만 답한다", async () => {
  save([
    item({ details: [line("1. [ask] 지난 질문", true), line("2. 구현"), line("3. [ask] 색을 정한다"), line("4. 배포")] }),
    item({ id: "one", details: [line("1. 구현", true), line("2. 색을 정한다")] }),
  ])
  const result = await orch(["answer", "x", "one", "--text", "파랑"])
  assert.equal(result.code, 0, result.out)
  assert.deepEqual(result.out.trim().split("\n"), ["BOARD-ANSWER x 3 status=doing left=2", "BOARD-ANSWER one 2 status=doing left=0"])
  assert.deepEqual(
    items()[0].details!.map((row) => row.done),
    [true, false, true, false],
  )
})

test("작업 항목에서 답할 줄이 하나로 정해지지 않으면 그 항목만 거절하고 고를 줄을 낸다", async () => {
  const work = item({ status: "decide", details: [line("1. 끝난 일", true), line("2. 색을 정한다"), line("3. 구현"), line("3. 배포"), line("크기를 정한다")] })
  const asks = item({ id: "asks", details: [line("1. [ask] 색"), line("2. [ask] 글꼴"), line("3. 구현")] })
  // 작업이 붙은 night-decide 항목도 작업 항목이다
  const attached = { ...question(Q2, "1. 색을 정한다", "2. 글꼴을 정한다"), pr: ["7"] }
  save([work, asks, attached, question(Q1, "1. 가", "2. 나")])
  const before = items().slice(0, 3)
  const result = await orch(["answer", "x", "asks", Q2, Q1, "--text", "파랑"])
  assert.equal(result.code, 1)
  const lines = result.out.trim().split("\n")
  assert.equal(lines[0], "BOARD-ANSWER-REFUSED x: 작업 항목은 답할 줄을 고른다. 끝나지 않은 줄: 2. 색을 정한다 | L3 3. 구현 | L4 3. 배포 | L5 크기를 정한다")
  assert.equal(lines[1], "BOARD-ANSWER-REFUSED asks: 작업 항목은 답할 줄을 고른다. 끝나지 않은 줄: 1. [ask] 색 | 2. [ask] 글꼴 | 3. 구현")
  assert.match(lines[2], new RegExp(`^BOARD-ANSWER-REFUSED ${Q2}: `))
  assert.equal(lines[3], `BOARD-ANSWER ${Q1} 1,2 deleted`)
  assert.match(lines[4], new RegExp(`^BOARD-ANSWER-LEFT x, asks, ${Q2}\\. 다음: `))
  assert.deepEqual(items(), before)
  assert.deepEqual(handled(), [`사용자 답: 파랑 (항목 ${Q1}: 1. 가 / 2. 나)`])
})

test("작업 항목에 줄 없이 답한 명령을 다시 불러도 남은 할 일을 끝내지 않는다", async () => {
  save([item({ details: [line("1. [ask] 색을 정한다"), line("2. 구현")] })])
  await ok(["answer", "x", "--text", "파랑"], "BOARD-ANSWER x 1 status=doing left=1")
  // 답을 바꿔 불러도 남은 할 일이 새 답으로 끝나지 않는다
  for (const answer of ["파랑", "빨강"]) {
    const again = await orch(["answer", "x", "--text", answer])
    assert.equal(again.code, 1)
    assert.match(again.out, /^BOARD-ANSWER-REFUSED x: 오늘 이미 답한 줄이 있어.*: 2\. 구현\. .*--undo/)
  }
  assert.equal(items()[0].details![1].done, false)
  assert.equal(handled().length, 1)
})

test("작업 항목의 참고 줄은 고를 줄로 세지 않는다", async () => {
  save([item({ status: "decide", details: [line("1. 색을 정한다"), line("참고: 배경")] })])
  assert.match((await orch(["answer", "x", "--text", "파랑"])).out, /^BOARD-ANSWER x 1 status=decide left=1/)
  assert.deepEqual(handled(), ["사용자 답: 파랑 (항목 x: 1. 색을 정한다)"])
  // 참고 줄만 남은 뒤 다시 부르면 같은 답은 넘어가고 다른 답은 거절한다
  await ok(["answer", "x", "--text", "파랑"], "BOARD-ANSWER x already")
  const other = await orch(["answer", "x", "--text", "빨강"])
  assert.equal(other.code, 1)
  assert.match(other.out, /오늘 다른 답도 남았다.*--undo/)
  assert.equal(handled().length, 1)
})

test("답한 줄을 clear-done 으로 지운 뒤에도 줄 없이 답하면 남은 할 일을 끝내지 않는다", async () => {
  save([item({ details: [line("1. [ask] 색을 정한다"), line("2. 구현")] })])
  await ok(["answer", "x", "--text", "파랑"], "BOARD-ANSWER x 1 status=doing left=1")
  assert.equal((await orch(["clear-done", "x"])).code, 0)
  for (const answer of ["빨강", "파랑"]) {
    const again = await orch(["answer", "x", "--text", answer])
    assert.equal(again.code, 1, again.out)
    assert.match(again.out, /고른다: 1\. 구현\. .*orch night add/)
  }
  assert.deepEqual(items()[0].details, [line("1. 구현")])
  assert.equal(handled().length, 1)
})

test("답한 줄과 남은 줄의 글이 같아도 줄 없이 답하면 남은 줄을 끝내지 않는다", async () => {
  save([item({ details: [line("확인"), line("확인")] })])
  await ok(["answer", "x", "L1", "--text", "파랑"], "BOARD-ANSWER x L1 status=doing left=1")
  for (const answer of ["빨강", "파랑"]) {
    const again = await orch(["answer", "x", "--text", answer])
    assert.equal(again.code, 1, again.out)
    assert.match(again.out, /고른다: L2 확인\. /)
  }
  assert.equal(items()[0].details![1].done, false)
})

test("하나뿐인 줄에 답하다 보드 저장 앞에서 끊겨도 다시 부르면 이어 간다", async () => {
  save([item({ details: [line("1. 색을 정한다")] }), item({ id: "note", status: "decide", title: "색을 정한다", details: [line("참고: 배경")] })])
  for (const [id, output] of [
    ["x", "BOARD-ANSWER x 1 status=doing left=0"],
    ["note", "BOARD-ANSWER note L1 status=done left=0"],
  ]) {
    boardWriteSeam.before = () => {
      throw new Error("끊김")
    }
    assert.equal((await orch(["answer", id, "--text", "파랑"])).code, 1)
    delete boardWriteSeam.before
    await ok(["answer", id, "--text", "파랑"], output)
  }
  assert.equal(handled().length, 2)
})

test("작업 항목에 줄 없이 답하다 보드 저장 앞에서 끊겨도 다시 부르면 이어 간다", async () => {
  save([item({ details: [line("1. [ask] 색을 정한다"), line("2. 구현")] })])
  boardWriteSeam.before = () => {
    throw new Error("끊김")
  }
  assert.equal((await orch(["answer", "x", "--text", "파랑"])).code, 1)
  delete boardWriteSeam.before
  await ok(["answer", "x", "--text", "파랑"], "BOARD-ANSWER x 1 status=doing left=1")
  assert.equal(handled().length, 1)
})

test("줄이 없는 결정 항목은 제목에 답한 것으로 끝내고, 다시 부르면 넘어간다", async () => {
  save([
    { id: "model-new-a", status: "decide", title: "새 모델 a" },
    { id: "idle", status: "wait", title: "쉬는 일" },
  ])
  await ok(["answer", "model-new-a", "--text", "쓴다"], "BOARD-ANSWER model-new-a 제목 status=done left=0")
  assert.equal(items()[0].status, "done")
  assert.deepEqual(handled(), ["사용자 답: 쓴다 (항목 model-new-a: 새 모델 a)"])
  await ok(["answer", "model-new-a", "--text", "쓴다"], "BOARD-ANSWER model-new-a already")
  assert.equal((await orch(["answer", "idle", "--text", "쓴다"])).code, 1)
  assert.equal(handled().length, 1)
})

test("답을 적은 뒤 보드 저장 앞에서 끊겨도 다시 부르면 답을 두 번 적지 않고 이어 간다", async () => {
  save([question(Q1, "1. 공개 범위를 넓힐까")])
  boardWriteSeam.before = () => {
    throw new Error("끊김")
  }
  const cut = await orch(["answer", Q1, "--text", "넓힌다"])
  assert.equal(cut.code, 1)
  assert.deepEqual(ids(), [Q1])
  assert.equal(handled().length, 1)
  delete boardWriteSeam.before
  await ok(["answer", Q1, "--text", "넓힌다"], `BOARD-ANSWER ${Q1} 1 deleted`)
  assert.deepEqual(ids(), [])
  assert.equal(handled().length, 1)
})

test("이미 지운 항목에 같은 답이면 성공이고, 다른 답이나 없는 항목이면 기록하지 않고 거절한다", async () => {
  save([question(Q1, "1. 공개 범위를 넓힐까")])
  await ok(["answer", Q1, "--text", "넓힌다"], `BOARD-ANSWER ${Q1} 1 deleted`)
  await ok(["answer", Q1, "--text", "넓힌다"], `BOARD-ANSWER ${Q1} already`)
  for (const args of [
    ["answer", Q1, "--text", "넓히지 않는다"],
    ["answer", "none", "--text", "넓힌다"],
  ]) {
    const refused = await orch(args)
    assert.equal(refused.code, 1)
    assert.match(refused.out, /^BOARD-ANSWER-REFUSED \S+: 항목이 없다.*orch night add/)
  }
  assert.equal(handled().length, 1)
})

test("이미 끝난 줄에 같은 답은 넘어가고 다른 답은 거절한다", async () => {
  save([item({ details: [line("1. 색을 정한다"), line("2. 구현")] })])
  await ok(["answer", "x", "1", "--text", "파랑"], "BOARD-ANSWER x 1 status=doing left=1")
  await ok(["answer", "x", "1", "--text", "파랑"], "BOARD-ANSWER x already")
  const other = await orch(["answer", "x", "1", "--text", "빨강"])
  assert.equal(other.code, 1)
  assert.match(other.out, /이미 끝난 줄이다: 1\..*orch board mark x L1 --undo/)
  assert.equal(handled().length, 1)
})

test("다른 줄에 같은 글로 답한 적이 있어도 바꾼 답을 이미 반영한 것으로 넘기지 않는다", async () => {
  save([question(Q1, "1. 색을 바꿀까", "2. 글꼴을 바꿀까"), item({ details: [line("1. 색을 바꿀까"), line("2. 글꼴을 바꿀까")] })])
  for (const id of [Q1, "x"]) {
    assert.equal((await orch(["answer", id, "1", "--text", "예"])).code, 0)
    assert.equal((await orch(["answer", id, "2", "--text", "아니오"])).code, 0)
  }
  assert.deepEqual(ids(), ["x"])
  for (const args of [[Q1, "2"], [Q1, "1"], ["x", "2"], ["x"]]) {
    const refused = await orch(["answer", ...args, "--text", "예"])
    assert.equal(refused.code, 1, args.join(" ") + refused.out)
    assert.match(refused.out, /^BOARD-ANSWER-REFUSED /)
  }
  await ok(["answer", "x", "1", "--text", "예"], "BOARD-ANSWER x already")
  assert.equal(handled().length, 4)
})

test("되돌리고 답을 바꿨다가 처음 답으로 돌아오면 그 답이 기록의 마지막에 남는다", async () => {
  save([item({ details: [line("1. 색을 정한다"), line("2. 구현")] })])
  for (const answer of ["파랑", "빨강", "파랑"]) {
    await ok(["answer", "x", "1", "--text", answer], "BOARD-ANSWER x 1 status=doing left=1")
    await ok(["mark", "x", "1", "--undo"], "BOARD-MARK x 1 undo")
  }
  assert.deepEqual(
    handled().map((text) => text.slice(0, "사용자 답: 파랑".length)),
    ["사용자 답: 파랑", "사용자 답: 빨강", "사용자 답: 파랑"],
  )
})

test("여러 항목에 같은 답을 하고, 일부가 실패하면 나머지를 반영한 뒤 남은 것을 낸다", async () => {
  save([question(Q1, "1. 가"), item({ details: [line("1. 나"), line("2. 다")] }), question(Q2, "1. 라")])
  const args = ["answer", Q1, "x", "7", Q2, "--text", "권장안대로"]
  const result = await orch(args)
  assert.equal(result.code, 1)
  const lines = result.out.trim().split("\n")
  assert.equal(lines[0], `BOARD-ANSWER ${Q1} 1 deleted`)
  assert.match(lines[1], /^BOARD-ANSWER-REFUSED x: 7 줄이 없다/)
  assert.equal(lines[2], `BOARD-ANSWER ${Q2} 1 deleted`)
  assert.match(lines[3], /^BOARD-ANSWER-LEFT x 7\. 다음: /)
  assert.deepEqual(ids(), ["x"])
  assert.equal(handled().length, 2)
  // 고친 뒤 같은 명령을 다시 불러도 이미 답한 항목은 넘어간다
  const again = await orch(args.map((arg) => (arg === "7" ? "1" : arg)))
  assert.equal(again.code, 0, again.out)
  assert.deepEqual(again.out.trim().split("\n"), [`BOARD-ANSWER ${Q1} already`, "BOARD-ANSWER x 1 status=doing left=1", `BOARD-ANSWER ${Q2} already`])
})

test("답을 기록하지 못하면 보드를 바꾸지 않고 1 로 끝나며 남은 항목을 모두 낸다", async () => {
  save([question(Q1, "1. 가"), question(Q2, "1. 나")])
  const before = readFileSync(file, "utf8")
  mkdirSync(dirname(recordFile()), { recursive: true })
  writeFileSync(recordFile(), "깨진 기록\n")
  const result = await orch(["answer", Q1, Q2, "--text", "답"])
  assert.equal(result.code, 1)
  assert.match(result.out, new RegExp(`^BOARD-ANSWER-REFUSED ${Q1}: 답을 기록하지 못해 보드를 바꾸지 않았다: NIGHT-BROKEN .*\\nBOARD-ANSWER-LEFT ${Q1}, ${Q2}\\. 다음: `))
  assert.equal(readFileSync(file, "utf8"), before)
  assert.equal(readFileSync(recordFile(), "utf8"), "깨진 기록\n")
})

test("읽은 뒤 다른 프로세스가 줄을 바꿨으면 그 줄을 끝내지 않는다", async () => {
  save([question(Q1, "1. 가")])
  boardWriteSeam.before = () => {
    delete boardWriteSeam.before
    save([question(Q1, "1. 다른 질문")])
  }
  const result = await orch(["answer", Q1, "--text", "답"])
  assert.equal(result.code, 1)
  assert.match(result.out, /답은 기록했지만 보드에 반영하지 못했다: 읽은 뒤 줄이 바뀌었다/)
  assert.equal(items()[0].next![0].done, false)
})

test("설정한 보드에 반영하고, 인자가 틀리면 사용법 오류다", async () => {
  config("chosen.json")
  save([question(Q1, "1. 가")], join(repo, "chosen.json"))
  await ok(["answer", Q1, "--text", "- 로 시작하는 답"], `BOARD-ANSWER ${Q1} 1 deleted`)
  assert.deepEqual(JSON.parse(readFileSync(join(repo, "chosen.json"), "utf8")).items, [])
  for (const args of [["answer"], ["answer", Q1], ["answer", Q1, "--text", " "], ["answer", "--text", "답"], ["answer", Q1, "1", Q1, "2", "--text", "답"], ["answer", Q1, "--json", "--text", "답"]]) {
    const result = await orch(args)
    assert.equal(result.code, 2, args.join(" "))
    assert.match(result.err, /사용법: orch board answer/)
  }
  assert.match((await orch(["answer", "--help"])).out, /BOARD-ANSWER-LEFT/)
})

test("mark 의 맨 번호는 줄 순서가 아니라 화면의 단계 번호다", async () => {
  save([item({ details: [line("배경"), line("1. 색"), line("2. 글꼴"), line("3. 가"), line("3. 나")] })])
  await ok(["mark", "x", "2"], "BOARD-MARK x 2 done")
  assert.deepEqual(
    items()[0].details!.map((one) => one.done),
    [false, false, true, false, false],
  )
  const twice = await orch(["mark", "x", "3"])
  assert.equal(twice.code, 1)
  assert.match(twice.err, /둘 이상이다\. L 번호로 고른다: L4 3\. 가 \| L5 3\. 나/)
})

test("mark 는 show --full 의 L 번호로 줄을 끝내고 되돌리며, 마지막 결정 줄이면 바뀐 상태를 붙인다", async () => {
  save([item({ status: "decide", details: [line("배경", true), line("색을 정한다")] })])
  await ok(["show", "x", "--full"], "BOARD x decide 진행률 없음\nL1 ✓ 배경\nL2 색을 정한다")
  await ok(["mark", "x", "L2"], "BOARD-MARK x L2 done status=done")
  await ok(["mark", "x", "l2", "--undo"], "BOARD-MARK x L2 undo")
  assert.equal(items()[0].details![1].done, false)
  const missing = await orch(["mark", "x", "9"])
  assert.equal(missing.code, 1)
  assert.match(missing.err, /9 줄이 없다\. 있는 줄: L1 L2\. 줄은 orch board show x --full 로 본다/)
  assert.equal((await orch(["mark", "none", "1"])).code, 1)
  for (const args of [
    ["mark", "x"],
    ["mark", "x", "0"],
    ["mark", "x", "가"],
    ["step", "x", "1", "done", "--undo"],
  ])
    assert.equal((await orch(args)).code, 2, args.join(" "))
})
