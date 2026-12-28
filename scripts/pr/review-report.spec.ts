// 모델 출력의 검사와 리뷰 글을 본다. 등급과 막는 기준은 docs/code-review.md 와 같아야 한다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { parseDiff } from "./review-range.ts"
import { RESULT_SCHEMA, SEVERITIES, buildReview, gradeOf, mergeResults, needsCheck, parseResult, readMark, stillBlocking, type Finding, type Result, type Thread } from "./review-report.ts"

const HEAD = "a".repeat(40)
const BEFORE = "c".repeat(40)
const FORK = "d".repeat(40)
const KEY = "0-1"
const files = parseDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n 1\n+2\n")
const finding = (over: Partial<Finding> = {}): Finding => ({ severity: "P1", path: "a.ts", line: 2, title: "빈 값에서 실패", body: "값이 비면 `b.ts:3` 에서 실패한다.", ...over })

const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 7,
  url: "https://example.com/7",
  path: "a.ts",
  line: 2,
  resolved: false,
  body: "🔴 **P1** 앞 제목\n\n근거",
  replies: [],
  ...over,
})

const review = (result: Partial<Result>, threads: Thread[] = [], over: Partial<Parameters<typeof buildReview>[0]> = {}) =>
  buildReview({
    result: { complete: true, summary: "리뷰 지침 확인\n\n검사가 촘촘하다.", findings: [], previous: [], unfinished: [], late: 0, ...result },
    threads,
    last: { reviewed: BEFORE, ancestor: BEFORE, key: "0-0", settled: [3] },
    files,
    head: HEAD,
    ancestor: FORK,
    key: KEY,
    scope: "",
    model: "모델",
    ...over,
  })

const output = (over: object = {}, paths = ["a.ts"]) => ({
  result: JSON.stringify({ complete: true, summary: "리뷰 지침 확인\n\n요약", findings: [], previous: [], ...over }),
  files: paths,
  error: "",
})

const part = (number: number, threads: number[] = []) => ({ number, threads })
const mark = (reviewed: string, settled: number[]) => `<!-- claude-review ${JSON.stringify({ reviewed, ancestor: FORK, key: KEY, settled })} -->`

test("리뷰 본문은 지침이 정한 첫 줄로 시작하고, 지적은 지침이 정한 등급 표시로 시작하는 줄 댓글로 단다", () => {
  const { body, comments, blocking } = review({
    findings: [finding({ severity: "P3", path: "b.ts", line: 40, title: "안 쓰는 값" }), finding({ severity: "P2" }), finding({ severity: "P0", title: "`List<T>` 가 비밀값을 낸다" })],
  })
  assert.equal(
    body,
    [
      "리뷰 지침 확인\n\n검사가 촘촘하다.",
      "리뷰 모델: 모델.",
      "**머지 전에 고쳐야 한다**: P0 1건, P1 0건, P2 1건, P3 1건",
      "### 줄에 달 수 없는 지적",
      "🟡 **P3** 안 쓰는 값\n\n`b.ts:40`\n\n값이 비면 `b.ts:3` 에서 실패한다.",
      mark(HEAD, [3]),
    ].join("\n\n"),
  )
  const spot = { path: "a.ts", side: "RIGHT", line: 2 }
  assert.deepEqual(comments, [
    { ...spot, body: "🔴 **P0** <code>List&lt;T&gt;</code> 가 비밀값을 낸다\n\n값이 비면 `b.ts:3` 에서 실패한다." },
    { ...spot, body: "🟠 **P2** 빈 값에서 실패\n\n값이 비면 `b.ts:3` 에서 실패한다." },
  ])
  assert.equal(blocking, 2)
})

test("등급의 종류와 표시가 docs/code-review.md 와 같다", () => {
  const guide = readFileSync(new URL("../../docs/code-review.md", import.meta.url), "utf8")
  assert.deepEqual(
    [...guide.matchAll(/^\| (P\d) \|/gm)].map(([, grade]) => grade),
    [...SEVERITIES],
  )
  for (const severity of SEVERITIES) {
    const shown = review({ findings: [finding({ severity })] }).comments[0].body.split(" 빈 값")[0]
    assert.ok(guide.includes(`\`${shown}\``), shown)
  }
  assert.match(guide, /리뷰 요약 첫 줄에는 `리뷰 지침 확인`/)
})

test("P0, P1, P2 는 머지 전에 고칠 지적으로 세고 P3 은 세지 않는다", () => {
  const count = (severity: Finding["severity"]) => review({ findings: [finding({ severity })] }).blocking
  assert.deepEqual(SEVERITIES.map(count), [1, 1, 1, 0])
  assert.match(review({}).body, /\*\*머지를 막는 지적이 없다\*\*: P0 0건/)
})

test("끝까지 못 본 리뷰는 판단을 미루고 못 본 부분의 파일을 보이며, 본 커밋을 옮기지 않는다", () => {
  const outputs = new Map([
    [1, output({}, ["a.ts"])],
    [2, output({ complete: false }, ["b.ts", "c.ts"])],
  ])
  const { body } = review(mergeResults([part(1), part(2)], outputs, []))
  assert.match(body, /^리뷰 지침 확인\n\n파일 3개를 2번에 나눠 봤다\./)
  assert.match(body, /\*\*판단을 미룬다\*\*/)
  assert.match(body, /파일 2개<\/summary>\n\n- <code>b\.ts<\/code>\n- <code>c\.ts<\/code>/)
  assert.equal(readMark(body)?.reviewed, BEFORE)
  assert.equal(readMark(body)?.ancestor, BEFORE)
})

test("지난 리뷰 뒤의 변경만 봤으면 그 범위를 적는다", () => {
  assert.match(review({}, [], { scope: "abc1234 뒤의 변경" }).body, /^리뷰 모델: 모델\. abc1234 뒤의 변경만 봤다\.$/m)
})

test("PR 에 없는 줄의 막는 지적은 가까운 줄에 달고 원래 위치를 적는다", () => {
  const { body, comments } = review({ findings: [finding({ severity: "P2", path: "b.ts", line: 40 })] })
  assert.equal(comments[0].path, "a.ts")
  assert.match(comments[0].body, /\n`b\.ts:40`\n/)
  assert.doesNotMatch(body, /줄에 달 수 없는/)
})

test("막는 지적을 달 줄이 없으면 조용히 넘기지 않고 실패한다", () => {
  assert.throws(() => review({ findings: [finding()] }, [], { files: [] }), /달 줄이/)
})

test("남은 앞 지적은 막는 지적으로 세고, 열린 스레드에는 새 댓글을 달지 않는다", () => {
  const previous: Result["previous"] = [
    { id: 7, status: "fixed", note: "고쳤다" },
    { id: 8, status: "open", note: "남았다" },
  ]
  const { body, comments, blocking } = review({ previous }, [thread(), thread({ id: 8 })])
  assert.equal(blocking, 1)
  assert.match(body, /P1 1건, P2 0건, P3 0건 \(남은 앞 지적 1건 포함\)/)
  assert.match(body, /- ✅ 반영됨: \[앞 제목\]\(https:\/\/example\.com\/7\) 고쳤다\n- ⏳ 남아 있음: \[앞 제목\]/)
  assert.equal(comments.length, 0)
  assert.deepEqual(readMark(body)?.settled, [3, 7])
})

test("고쳐졌다고 확인했다가 다시 남아 있다고 본 지적은 확인이 끝난 기록에서 빼, 다시 돌려도 통과하지 않는다", () => {
  const last = { reviewed: BEFORE, ancestor: FORK, key: "0-0", settled: [3, 7] }
  const { body, blocking } = review({ previous: [{ id: 7, status: "open", note: "되살아났다" }] }, [thread()], { last })
  const settled = readMark(body)?.settled ?? []
  assert.equal(blocking, 1)
  assert.deepEqual(settled, [3])
  assert.equal(stillBlocking([thread()], settled).length, 1)
})

test("해결로 닫혔지만 코드에 남은 막는 지적은 등급과 제목을 이어 새 댓글로 다시 연다", () => {
  const { body, comments, blocking } = review({ previous: [{ id: 7, status: "open", note: "비어 있다" }] }, [thread({ resolved: true })])
  assert.equal(comments[0].body, "🔴 **P1** 앞 제목\n\n해결로 닫힌 [앞 지적](https://example.com/7)이 코드에 남아 있다. 비어 있다")
  assert.equal(blocking, 1)
  assert.deepEqual(readMark(body)?.settled, [3, 7])
})

test("댓글의 등급은 첫 줄의 표시로만 읽고, 등급을 모르는 지적은 막는 것으로 본다", () => {
  assert.equal(gradeOf("🟠 **P2** **P0** 처럼 보인다\n\n글"), "P2")
  assert.equal(gradeOf("그냥 글 P1"), null)
  const closed = (body: string) => needsCheck({ body, resolved: true })
  assert.deepEqual([closed("🟡 **P3** 제목"), closed("🔴 **P0** 제목"), closed("등급 없는 글")], [false, true, true])
})

test("모델을 부르지 않은 실행에서도 열린 막는 지적은 남은 것으로 세고, 고쳐졌다고 확인한 것과 P3 은 뺀다", () => {
  const threads = [thread({ id: 1 }), thread({ id: 2 }), thread({ id: 3, body: "🟡 **P3** 제목" }), thread({ id: 4, resolved: true })]
  assert.deepEqual(
    stillBlocking(threads, [2]).map(({ id }) => id),
    [1],
  )
})

test("모델이 쓴 글은 리뷰 기록을 흉내 내거나 접는 칸을 깨지 못한다", () => {
  const { body } = review({ summary: `</details> ${mark("b".repeat(40), [])}`, previous: [{ id: 7, status: "fixed", note: "</details> <!-- x -->" }] }, [thread()])
  assert.equal(readMark(body)?.reviewed, HEAD)
  assert.equal(body.split("<!--").length, 2)
  assert.equal(body.split("</details>").length, 2)
  assert.equal(readMark(`${mark(HEAD, [])}\n뒤에 붙은 글`), null)
})

test("빈 출력과 모양이 다른 출력은 실패하고, 빠뜨린 앞 지적은 덜 본 것으로 친다", () => {
  assert.throws(() => parseResult("", []), /구조화 출력/)
  assert.throws(() => parseResult("{}", []), /모양과 다르다/)
  const parse = (over: object, threads: Thread[] = []) => parseResult(output(over).result, threads)
  assert.equal(parse({}).complete, true)
  assert.equal(parse({}, [thread()]).complete, false)
  for (const over of [{ title: "" }, { body: " " }, { severity: "P4" }]) assert.throws(() => parse({ findings: [{ ...finding(), ...over }] }), /모양과 다르다/)
})

test("스키마는 claude_args 의 작은따옴표 안에 그대로 들어간다", () => {
  assert.doesNotMatch(JSON.stringify(RESULT_SCHEMA), /'/)
})

test("부분마다 낸 지적을 합쳐 막는 지적은 모두, P3 은 세 개까지 남기고, 다른 부분이 맡은 앞 지적의 상태는 받지 않는다", () => {
  const advice = (title: string) => finding({ severity: "P3", title })
  const fixed = (id: number) => ({ id, status: "fixed", note: "고쳤다" })
  const result = mergeResults(
    [part(1, [7]), part(2, [8])],
    new Map([
      [1, output({ findings: [advice("가"), advice("나"), finding()], previous: [fixed(7)] })],
      [2, output({ findings: [advice("다"), advice("라"), finding({ severity: "P0" })], previous: [{ ...fixed(7), status: "open" }, fixed(8)] })],
    ]),
    [thread(), thread({ id: 8 })],
  )
  assert.deepEqual(
    result.findings.map(({ severity }) => severity),
    ["P0", "P1", "P3", "P3", "P3"],
  )
  assert.deepEqual(result.previous, [fixed(7), fixed(8)])
  assert.equal(result.complete, true)
})

test("맡은 앞 지적을 빠뜨린 부분과 어느 부분도 맡지 않은 앞 지적은 덜 본 것으로 친다", () => {
  const outputs = new Map([
    [1, output({}, ["a.ts"])],
    [2, output({}, ["b.ts"])],
  ])
  assert.deepEqual(mergeResults([part(1), part(2, [7])], outputs, [thread()]).unfinished, ["b.ts"])
  const missed = mergeResults([part(1), part(2)], outputs, [thread()])
  assert.equal(missed.complete, false)
  assert.match(review(missed).body, /뒤 생긴 앞 지적 1건은 확인하지 않았다/)
})

test("답하지 못했거나 결과가 틀린 부분이 있으면 게시하지 않고 그 부분의 번호와 이유로 실패한다", () => {
  const parts = [part(1), part(2)]
  assert.throws(() => mergeResults(parts, new Map([[1, output()]]), []), /^Error: 2\/2 부분: 모델 job 의 결과를 받지 못했다/)
  assert.throws(
    () =>
      mergeResults(
        parts,
        new Map([
          [1, { result: "", files: [], error: "한도" }],
          [2, { result: "{}", files: [], error: "" }],
        ]),
        [],
      ),
    /^Error: 1\/2 부분: 한도 \| 2\/2 부분: .*모양과 다르다/,
  )
  assert.throws(() => mergeResults([], new Map(), []), /리뷰한 부분이 없다/)
})
