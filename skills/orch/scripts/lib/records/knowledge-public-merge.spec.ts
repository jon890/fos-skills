// 공개 지식 머지 검사(lib/records/knowledge-public-merge.ts)를 가짜 git 으로 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { test as nodeTest } from "node:test"
import { docPath, renderDoc } from "../../core/knowledge-public.ts"
import { type RunResult, withRun } from "../proc.ts"
import { PublicGit } from "../../../tests/helpers/public-git.ts"
import { checkPublicMerge, mergeProblem, parseNameStatus } from "./knowledge-public-merge.ts"

let fake: PublicGit

const test = (name: string, body: () => void) =>
  nodeTest(name, () => {
    fake = new PublicGit()
    withRun(fake.runner, body)
  })

const LINK = "https://example.com/docs 공식 문서"
const good = (topic: string, context = `${topic} 설정은 Settings 에 있다`) => fake.doc(renderDoc({ topic, verified: "2026-12-16", context: [context], evidence: [LINK] }))
const A = docPath("codex-리뷰")
const B = docPath("배포-알림")

test("-z 이름 변경 출력에서 옛 경로와 새 경로를 함께 읽고, 꼴이 다르면 null 이다", () => {
  assert.deepEqual(parseNameStatus("R100\0a.md\0b.md\0M\0c.md\0D\0d.md\0"), [
    { status: "R", from: "a.md", to: "b.md" },
    { status: "M", from: null, to: "c.md" },
    { status: "D", from: "d.md", to: null },
  ])
  assert.deepEqual(parseNameStatus("C75\0a.md\0b.md\0M\0c.md"), [
    { status: "C", from: null, to: "b.md" },
    { status: "M", from: null, to: "c.md" },
  ])
  assert.equal(parseNameStatus("R100\0a.md\0"), null)
  assert.equal(parseNameStatus("M\0"), null)
  assert.equal(parseNameStatus("??\0x\0"), null)
})

test("공개 경로를 건드리지 않은 PR 은 none 이고 기존 머지 경로를 쓴다", () => {
  const base = fake.commit({ [A]: good("Codex 리뷰") })
  const head = fake.commit({ [A]: good("Codex 리뷰"), "README.md": fake.doc("x") }, [base], "docs: readme")
  assert.equal(checkPublicMerge("/r", base, head).verdict, "none")
  const moved = fake.commit({ [A]: good("Codex 리뷰"), "docs/a.md": fake.doc("x") }, [head], "docs: 옮김")
  assert.equal(checkPublicMerge("/r", head, moved).verdict, "none")
  assert.equal(checkPublicMerge("/r", moved, fake.commit({ [A]: good("Codex 리뷰") }, [moved], "docs: 지움")).verdict, "none")
})

test("공개 문서를 바르게 더한 PR 은 합친 트리와 경로를 결과에 넣어 통과한다", () => {
  const base = fake.commit({})
  const head = fake.commit({ [A]: good("Codex 리뷰") }, [base], "docs: 공개")
  const got = checkPublicMerge("/r", base, head)
  assert.equal(got.verdict, "pass")
  assert.deepEqual(got.verdict === "pass" && got.paths, [A])
  assert.equal(mergeProblem(got), null)
})

test("공개 경로 밖 파일을 공개 경로로 옮기면 더한 문서로 보고 꼴과 규칙을 검사한다", () => {
  const base = fake.commit({ "notes/x.md": fake.doc("# 사내 메모\n내부 주소 10.1.2.3\n") })
  const head = fake.commit({ [A]: fake.doc("# 사내 메모\n내부 주소 10.1.2.3\n") }, [base], "docs: 옮김")
  const got = checkPublicMerge("/r", base, head)
  assert.equal(got.verdict, "blocked")
  assert.match(mergeProblem(got)!, new RegExp(`${A} 문서 꼴`))
})

test("정해진 칸 밖의 절에 비밀값을 넣은 공개 문서는 합친 결과에서 문서 꼴로 막는다", () => {
  const base = fake.commit({})
  const text = renderDoc({ topic: "Codex 리뷰", verified: "2026-12-16", context: ["Codex 리뷰 설정은 Settings 에 있다"], evidence: [LINK] })
  const head = fake.commit({ [A]: fake.doc(`${text}\n## 메모\n\npassword: synthetic-only\n`) }, [base], "docs: 공개")
  const got = checkPublicMerge("/r", base, head)
  assert.equal(got.verdict, "blocked")
  assert.match(mergeProblem(got)!, new RegExp(`${A} 문서 꼴`))
  assert.doesNotMatch(mergeProblem(got)!, /synthetic-only/, "사유에 값을 담지 않는다")
})

test("공개 문서를 지우거나 공개 경로 밖으로 옮기는 것은 공개 내용을 늘리지 않아 통과한다", () => {
  const base = fake.commit({ [A]: good("Codex 리뷰"), [B]: good("배포 알림") })
  const head = fake.commit({ "archive/a.md": good("Codex 리뷰") }, [base], "docs: 정리")
  const got = checkPublicMerge("/r", base, head)
  assert.equal(got.verdict, "pass")
  assert.deepEqual(got.verdict === "pass" && got.paths, [])
})

test("하위 폴더, 잘못된 파일 이름, 심볼릭 링크는 공개 경로에 둘 수 없다", () => {
  const base = fake.commit({})
  const head = fake.commit({ "docs/knowledge/public/sub/a.md": good("a"), "docs/knowledge/public/README.txt": fake.doc("x"), [B]: fake.doc("../../secret", "120000") }, [base], "docs: 꼴")
  const got = checkPublicMerge("/r", base, head)
  assert.equal(got.verdict, "blocked")
  assert.deepEqual(got.verdict === "blocked" && got.reasons.sort(), [
    "docs/knowledge/public/README.txt 파일 이름이나 위치",
    "docs/knowledge/public/sub/a.md 파일 이름이나 위치",
    `${B} 일반 파일이 아니다`,
  ])
})

test("head 는 그대로이고 base 만 움직였을 때 합친 내용에서만 생기는 위반을 막는다", () => {
  const root = fake.commit({ [A]: good("Codex 리뷰") })
  // PR 은 근거 줄만 고쳤다. 그 사이 base 는 같은 문서의 작업 맥락에 사내 주소를 넣었다(다른 경로로 들어온 위반)
  const prDoc = renderDoc({ topic: "Codex 리뷰", verified: "2026-12-16", context: ["Codex 리뷰 설정은 Settings 에 있다"], evidence: [LINK, "https://example.com/more 추가 문서"] })
  const head = fake.commit({ [A]: fake.doc(prDoc) }, [root], "docs: 근거")
  assert.equal(checkPublicMerge("/r", root, head).verdict, "pass")
  const moved = fake.commit({ [A]: good("Codex 리뷰"), [B]: good("배포 알림", "배포 서버는 10.0.0.8 이다") }, [root], "docs: 다른 경로")
  // B 는 PR 이 바꾼 파일이 아니라 이 PR 의 검사 대상이 아니다. PR 이 바꾼 A 의 합친 내용만 본다
  assert.equal(checkPublicMerge("/r", moved, head).verdict, "pass")
  const conflicting = fake.commit({ [A]: good("Codex 리뷰", "새 설정 화면은 http://10.0.0.9/admin 이다") }, [root], "docs: 겹침")
  const got = checkPublicMerge("/r", conflicting, head)
  assert.deepEqual([got.verdict, mergeProblem(got)], ["unknown", "공개 지식 검사 불가: 최신 기준 브랜치와 합치면 충돌한다"])
})

test("합친 결과의 공개 문서가 자동 규칙에 걸리면 위반 사유만 돌려주고 값은 넣지 않는다", () => {
  const base = fake.commit({})
  const head = fake.commit({ [A]: good("Codex 리뷰", "관리 화면은 10.20.30.40 이다") }, [base], "docs: 공개")
  const got = checkPublicMerge("/r", base, head)
  assert.deepEqual(got.verdict === "blocked" && got.reasons.length, 1, "같은 문서를 두 번 알리지 않는다")
  assert.doesNotMatch(mergeProblem(got)!, /10\.20\.30\.40/)
})

test("변경 목록이나 합친 트리를 계산하지 못하면 검사 불가로 머지를 보류한다", () => {
  const base = fake.commit({})
  const head = fake.commit({ [A]: good("Codex 리뷰") }, [base], "docs: 공개")
  fake.fail.add("diff")
  assert.equal(checkPublicMerge("/r", base, head).verdict, "unknown")
  fake.fail.clear()
  fake.fail.add("merge-tree")
  const got = checkPublicMerge("/r", base, head)
  assert.equal(got.verdict, "unknown")
  assert.match(mergeProblem(got)!, /합친 트리를 계산하지 못했다/)
})

test("기준 브랜치가 이름을 바꾼 문서에 합쳐지는 내용도 검사한다", () => {
  const root = fake.commit({ [A]: good("Codex 리뷰") })
  const base = fake.commit({ [B]: good("Codex 리뷰") }, [root], "docs: 이름 변경")
  const leak = good("Codex 리뷰", "담당은 fake.person@example.com 이다")
  const head = fake.commit({ [A]: leak }, [root], "docs: 고침")
  // 진짜 git 은 이름 변경을 따라 PR 의 고침을 새 이름에 합친다. 가짜 git 은 이름 변경을 모르므로 합친 트리를 직접 준다
  const tree = fake.commit({ [B]: leak })
  const got = withRun(
    (argv, opts) => (argv.includes("merge-tree") ? { code: 0, stdout: `${tree}\n`, stderr: "", timedOut: false } : fake.runner(argv, opts)),
    () => checkPublicMerge("/r", base, head),
  )
  assert.equal(got.verdict, "blocked")
  assert.match(mergeProblem(got)!, new RegExp(B))
  assert.doesNotMatch(mergeProblem(got)!, /fake\.person/)
})

test("이름이 규칙에 맞지 않는 공개 파일을 지우거나 고쳐 부르는 PR 은 통과한다", () => {
  const bad = "docs/knowledge/public/Review Doc.md"
  const base = fake.commit({ [bad]: good("Codex 리뷰") })
  assert.equal(checkPublicMerge("/r", base, fake.commit({}, [base], "docs: 지움")).verdict, "pass")
  const got = checkPublicMerge("/r", base, fake.commit({ [A]: good("Codex 리뷰") }, [base], "docs: 이름 고침"))
  assert.equal(got.verdict, "pass")
  assert.deepEqual(got.verdict === "pass" && got.paths, [A])
})

test("기준 브랜치가 공개 경로로 옮긴 문서를 옛 경로에서 고치는 PR 도 검사한다", () => {
  const root = fake.commit({ "docs/draft.md": good("Codex 리뷰") })
  const base = fake.commit({ [A]: good("Codex 리뷰") }, [root], "docs: 공개로 옮김")
  const leak = good("Codex 리뷰", "담당은 fake.person@example.com 이다")
  const head = fake.commit({ "docs/draft.md": leak }, [root], "docs: 고침")
  // 진짜 git 은 이름 변경을 따라 새 경로에 합친다
  const tree = fake.commit({ [A]: leak })
  const got = withRun(
    (argv, opts) => (argv.includes("merge-tree") ? { code: 0, stdout: `${tree}\n`, stderr: "", timedOut: false } : fake.runner(argv, opts)),
    () => checkPublicMerge("/r", base, head),
  )
  assert.equal(got.verdict, "blocked")
})

test("공개 경로 밖 PR 도 합친 트리의 목록을 읽지 못하면 none 으로 넘기지 않는다", () => {
  const base = fake.commit({ "README.md": fake.doc("a") })
  const head = fake.commit({ "README.md": fake.doc("b") }, [base], "docs: b")
  const got = withRun(
    (argv, opts) => (argv.includes("--no-renames") ? { code: 128, stdout: "", stderr: "fatal: fake", timedOut: false } : fake.runner(argv, opts)),
    () => checkPublicMerge("/r", base, head),
  )
  assert.equal(got.verdict, "unknown")
})

test("공개 경로와 상관없는 PR 은 합치면 충돌해도 none 이다", () => {
  const root = fake.commit({ "README.md": fake.doc("a") })
  const base = fake.commit({ "README.md": fake.doc("b") }, [root], "docs: b")
  const head = fake.commit({ "README.md": fake.doc("c") }, [root], "docs: c")
  assert.equal(checkPublicMerge("/r", base, head).verdict, "none")
})

for (const [name, answer] of [
  ["시간 초과", { code: 124, stdout: "", stderr: "", timedOut: true }],
  ["오류", { code: 128, stdout: "", stderr: "fatal: fake", timedOut: false }],
] as const) {
  test(`공개 경로로 옮겨진 문서를 고치는 PR 은 합치기 계산이 ${name}로 끝나면 none 이 아니라 unknown 이다`, () => {
    const root = fake.commit({ "docs/draft.md": good("Codex 리뷰"), "README.md": fake.doc("a") })
    const base = fake.commit({ [A]: good("Codex 리뷰"), "README.md": fake.doc("a") }, [root], "docs: 공개로 옮김")
    const check = (from: string) =>
      withRun(
        (argv, opts) => (argv.includes("merge-tree") ? answer : fake.runner(argv, opts)),
        () => checkPublicMerge("/r", from, fake.commit({ "docs/draft.md": good("Codex 리뷰", "고친 사실이다"), "README.md": fake.doc("a") }, [root], "docs: 고침")),
      )
    assert.equal(check(base).verdict, "unknown")
    // 기준 브랜치가 공개 경로를 바꾸지 않았으면 합친 결과의 공개 문서도 그대로다. 합치기를 계산하지 못해도 막지 않는다
    const other = fake.commit({ "docs/draft.md": good("Codex 리뷰"), "README.md": fake.doc("b") }, [root], "docs: b")
    assert.equal(check(other).verdict, "none")
  })
}

test("공개 경로를 건드리지 않은 PR 도 충돌한 합친 트리에 새 공개 문서가 생기면 none 으로 넘기지 않는다", () => {
  const root = fake.commit({ "docs/draft/review.md": good("Codex 리뷰") })
  const base = fake.commit({ [A]: good("Codex 리뷰") }, [root], "docs: 폴더째 공개로 옮김")
  const head = fake.commit({ "docs/draft/review.md": good("Codex 리뷰"), "docs/draft/new.md": good("새 문서") }, [root], "docs: 더함")
  // 진짜 git 은 옛 폴더에 더한 문서를 새 폴더로 옮겨 놓고 충돌로 알린다
  const tree = fake.commit({ [A]: good("Codex 리뷰"), "docs/knowledge/public/new.md": good("새 문서") })
  const got = withRun(
    (argv, opts) => (argv.includes("merge-tree") ? { code: 1, stdout: `${tree}\n`, stderr: "", timedOut: false } : fake.runner(argv, opts)),
    () => checkPublicMerge("/r", base, head),
  )
  assert.equal(got.verdict, "unknown")
})

// match 에 맞는 git 호출만 answer 로 답한다. args 는 `git -C <저장소>` 뒤의 인자다
function checkWith(match: (args: string[]) => boolean, answer: Partial<RunResult>, base: string, head: string) {
  return withRun(
    (argv, opts) => (match(argv.slice(3)) ? { code: 0, stdout: "", stderr: "", timedOut: false, ...answer } : fake.runner(argv, opts)),
    () => checkPublicMerge("/r", base, head),
  )
}

test("PR 이 바꾼 파일 목록만 읽지 못해도 공개 경로를 건드리지 않은 PR 로 보지 않는다", () => {
  const base = fake.commit({})
  const head = fake.commit({ [A]: good("Codex 리뷰", "관리 화면은 10.20.30.40 이다") }, [base], "docs: 공개")
  const names = (args: string[]) => args.includes("--name-status")
  assert.match(mergeProblem(checkWith(names, { code: 128 }, base, head))!, /검사 불가: 변경 목록을 읽지 못했다/)
  assert.match(mergeProblem(checkWith(names, { stdout: "??\0x\0" }, base, head))!, /검사 불가: 변경 목록 꼴을 읽지 못했다/)
})

test("합친 트리에서 공개 문서를 찾거나 읽지 못하면 통과가 아니라 검사 불가다", () => {
  const base = fake.commit({})
  const head = fake.commit({ [A]: good("Codex 리뷰", "관리 화면은 10.20.30.40 이다") }, [base], "docs: 공개")
  for (const [step, why] of [
    ["ls-tree", /합친 트리에서 찾지 못했다/],
    ["cat-file", /읽지 못했다/],
  ] as const) {
    const got = checkWith((args) => args[0] === step, { code: 128 }, base, head)
    assert.equal(got.verdict, "unknown", step)
    assert.match(mergeProblem(got)!, why)
  }
})

test("합치기 계산이 트리를 내고도 충돌이 아닌 오류로 끝나면 그 트리를 믿지 않는다", () => {
  const root = fake.commit({ "README.md": fake.doc("a") })
  const base = fake.commit({ "README.md": fake.doc("a"), [B]: good("배포 알림") }, [root], "docs: 공개")
  const outside = fake.commit({ "README.md": fake.doc("b") }, [root], "docs: b")
  const inside = fake.commit({ "README.md": fake.doc("a"), [A]: good("Codex 리뷰") }, [root], "docs: 공개")
  for (const head of [outside, inside]) assert.equal(checkWith((args) => args[0] === "merge-tree", { code: 128, stdout: `${base}\n` }, base, head).verdict, "unknown")
})

test("기준 브랜치가 공개 문서를 바꿨어도 합친 결과의 공개 문서가 그대로면 충돌한 PR 도 none 이다", () => {
  const root = fake.commit({ "README.md": fake.doc("a") })
  const base = fake.commit({ "README.md": fake.doc("b"), [B]: good("배포 알림") }, [root], "docs: 공개")
  assert.equal(checkPublicMerge("/r", base, fake.commit({ "README.md": fake.doc("c") }, [root], "docs: c")).verdict, "none")
  assert.equal(checkPublicMerge("/r", base, fake.commit({ "README.md": fake.doc("a"), "x.md": fake.doc("x") }, [root], "docs: x")).verdict, "none")
})

test("기준 브랜치에 같은 내용이 이미 들어갔어도 PR 이 더한 공개 문서를 검사한다", () => {
  const root = fake.commit({})
  const leak = { [A]: good("Codex 리뷰", "관리 화면은 10.20.30.40 이다") }
  assert.equal(checkPublicMerge("/r", fake.commit(leak, [root], "docs: 먼저"), fake.commit(leak, [root], "docs: 나중")).verdict, "blocked")
})

test("공개 문서의 종류를 바꾸는 PR 은 막고, 실행 권한이 붙은 일반 문서는 내용으로 판정한다", () => {
  const base = fake.commit({ [A]: good("Codex 리뷰") })
  const head = fake.commit({ [A]: { ...good("Codex 리뷰"), mode: "100755" } }, [base], "docs: 권한")
  assert.equal(checkPublicMerge("/r", base, head).verdict, "pass")
  const got = checkWith((args) => args.includes("--name-status"), { stdout: `T\0${A}\0` }, base, head)
  assert.deepEqual(got.verdict === "blocked" && got.reasons, [`${A} 변경 종류 T`])
})

test("기준 브랜치가 바꾼 이름에 합쳐진 문서가 규칙을 지키면 그 새 경로를 결과에 넣는다", () => {
  const root = fake.commit({ [A]: good("Codex 리뷰") })
  const base = fake.commit({ [B]: good("Codex 리뷰") }, [root], "docs: 이름 변경")
  const edited = good("Codex 리뷰", "고친 사실이다")
  const head = fake.commit({ [A]: edited }, [root], "docs: 고침")
  const got = checkWith((args) => args[0] === "merge-tree", { stdout: `${fake.commit({ [B]: edited })}\n` }, base, head)
  assert.ok(got.verdict === "pass" && got.paths.includes(B), JSON.stringify(got))
})
