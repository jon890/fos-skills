// check_feature 가 Git 의 예전 판과 비교하는 검사의 경계 테스트. 확인 뒤 바뀐 행은 실패, 답이 바뀐 결정을 적은 옛 줄은 경고다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { sameMeaning } from "../scripts/spec_history.ts"
import { DESIGN, FEATURE, git, Repo, type Result, run, tempDir, VALID_REQ } from "./helpers.ts"

const SPEC = "docs/features/cancel/spec.md"
const DESIGN_PATH = "docs/features/cancel/design.md"

let commits = 0

// 내용이 같은 커밋도 만들 수 있게 커밋마다 다른 파일 내용을 둔다
const commit = (repo: Repo, message: string) => {
  repo.file("note.txt", `${message} ${++commits}`)
  repo.git("add", ".")
  repo.git("commit", "--quiet", "-m", message)
}

// origin/HEAD 를 지금 커밋으로 맞춘다. 여기까지가 이미 머지된 내용이다
const publish = (repo: Repo) => {
  repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD").trim())
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
}

// 빈 main 을 머지한 뒤 작업 브랜치에서 확인받은 스펙을 커밋한 저장소
function confirmed(spec = VALID_REQ, others: Record<string, string> = {}): Repo {
  const repo = new Repo("plan-history-", true)
  commit(repo, "base")
  publish(repo)
  repo.git("checkout", "--quiet", "-b", "feature")
  repo.file(SPEC, spec)
  for (const [path, text] of Object.entries(others)) repo.file(path, text)
  commit(repo, "confirm")
  return repo
}

const check = (repo: Repo, ...args: string[]): Result => repo.run(FEATURE, [SPEC, ...args])

const edit = (from: string, to: string, text = VALID_REQ) => {
  assert.ok(text.includes(from), from)
  return text.replace(from, to)
}

const CHANGED = edit("| 타 사용자는 거부 |", "| 관리자만 거부 |")

test("확인 뒤 요구사항의 인수 조건을 바꾸면 커밋 전과 뒤 모두 실패하고 바뀐 행과 할 일을 알린다", () => {
  const repo = confirmed()
  assert.equal(check(repo).code, 0, check(repo).stdout)
  repo.file(SPEC, CHANGED)
  for (const stage of ["uncommitted", "committed"]) {
    const result = check(repo)
    assert.equal(result.code, 1, `${stage}: ${result.stdout}${result.stderr}`)
    assert.match(result.stdout, /^[0-9]+행: REQ1: 사용자 확인 뒤 요구사항 행이 바뀌었다\(확인한 커밋 [0-9a-f]{7}\)\. 사용자에게 다시 확인받고 확인 줄의 날짜를 고친다/m)
    assert.doesNotMatch(result.stdout, /REQ2/)
    commit(repo, "review fix")
  }
})

test("확인 줄의 날짜를 고쳐 다시 확인한 스펙은 커밋 전과 뒤 모두 통과한다", () => {
  const repo = confirmed()
  repo.file(SPEC, CHANGED)
  commit(repo, "review fix")
  repo.file(SPEC, edit("확인: 2026-11-02", "확인: 2026-11-05", CHANGED))
  assert.equal(check(repo).code, 0, check(repo).stdout)
  commit(repo, "reconfirm")
  assert.equal(check(repo).code, 0, check(repo).stdout)
})

test("같은 날 다시 확인하면 재확인 줄을 써서 통과하고, 그 뒤 또 바꾸면 실패한다", () => {
  const repo = confirmed()
  const again = edit("확인: 2026-11-02\n", "확인: 2026-11-02\n재확인: 거부 대상\n", CHANGED)
  repo.file(SPEC, again)
  assert.equal(check(repo).code, 0, check(repo).stdout)
  commit(repo, "reconfirm")
  assert.equal(check(repo).code, 0, check(repo).stdout)
  repo.file(SPEC, edit("| 반복해도 부작용 없음 |", "| 두 번째는 거부 |", again))
  commit(repo, "another change")
  const result = check(repo)
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /REQ2: 사용자 확인 뒤/)
})

test("오타, 띄어쓰기, 링크, 표 정렬, 근거 칸, 작성자 결정만 고친 스펙은 통과한다", () => {
  const before = edit("| 타 사용자는 거부 |", "| 타 사용자의 조희를 [거부](a.md)한다 |")
  const repo = confirmed(before)
  const after = before
    .replace("조희를 [거부](a.md)한다", "조회를  [거부](b.md) 한다")
    .replace("| REQ2 | 멱등성 |", "|  REQ2  |  멱등성  |")
    .replace("| --- | --- | --- |\n| REQ1", "|:---|:---:|---:|\n| REQ1")
    .replace("대리 취소 요청이 없었다", "운영자 대리 취소 요청이 한 번도 없었다")
    .replace("| 반복 응답 | 200 |", "| 반복 응답 | 409 |")
    .concat("| DECISION3 | 알림 | 보낸다 | 작성자 | 새 행 |\n")
  repo.file(SPEC, after)
  commit(repo, "typo")
  const result = check(repo)
  assert.equal(result.code, 0, result.stdout)
})

test("사용자 결정의 답을 바꾸거나 요구사항을 더하거나 빼면 행마다 실패한다", () => {
  const repo = confirmed()
  const after = VALID_REQ.replace("| 취소 권한 | 소유자만 |", "| 취소 권한 | 소유자와 관리자 |").replace("| REQ2 | 멱등성 | 반복해도 부작용 없음 |\n", "| REQ3 | 알림 | 취소하면 알린다 |\n")
  repo.file(SPEC, after)
  const result = check(repo)
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /DECISION1: 사용자 확인 뒤 사용자 결정 행이 바뀌었다/)
  assert.match(result.stdout, /REQ3: 사용자 확인 뒤 요구사항 행이 생겼다/)
  assert.match(result.stdout, /^REQ2: 사용자 확인 뒤 요구사항 행이 빠졌다/m)
  assert.match(result.stdout, /위반 3건/)
})

test("사용자 결정을 작성자 결정으로 바꾸며 답까지 바꾸면 실패한다", () => {
  const repo = confirmed()
  repo.file(SPEC, edit("| 소유자만 | 사용자 2026-11-02 |", "| 누구나 | 작성자 |"))
  assert.match(check(repo).stdout, /DECISION1: 사용자 확인 뒤/)
})

test("--draft 는 확인 뒤 바뀐 행을 따지지 않는다", () => {
  const repo = confirmed()
  repo.file(SPEC, CHANGED)
  assert.equal(check(repo, "--draft").code, 0, check(repo, "--draft").stdout)
})

test("기준 브랜치에 이미 머지된 확인 없는 변경은 건드리지 않으면 막지 않고, 이번에 바꾼 행만 막는다", () => {
  const repo = confirmed()
  repo.file(SPEC, CHANGED)
  commit(repo, "merged without reconfirm")
  publish(repo)
  repo.git("checkout", "--quiet", "-b", "next")
  assert.equal(check(repo).code, 0, check(repo).stdout)
  repo.file(SPEC, edit("| 반복해도 부작용 없음 |", "| 두 번째는 거부 |", CHANGED))
  commit(repo, "next change")
  const result = check(repo)
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /REQ2/)
  assert.doesNotMatch(result.stdout, /REQ1/)
})

test("확인과 변경을 한 커밋으로 합친 브랜치는 통과한다", () => {
  const repo = confirmed()
  repo.file(SPEC, CHANGED)
  commit(repo, "review fix")
  repo.git("checkout", "--quiet", "-b", "squashed", "origin/main")
  repo.file(SPEC, CHANGED)
  commit(repo, "squash")
  assert.equal(check(repo).code, 0, check(repo).stdout)
})

test("main 에서 다시 확인한 변경을 합쳐도 작업 브랜치에서 확인 없이 바꾼 행만 실패한다", () => {
  const repo = confirmed()
  publish(repo)
  repo.git("branch", "other")
  // 작업 브랜치는 확인 없이 REQ2 를 바꾼다
  const mine = edit("| 반복해도 부작용 없음 |", "| 두 번째는 거부 |")
  repo.file(SPEC, mine)
  commit(repo, "unconfirmed change")
  // 다른 브랜치는 REQ1 을 다시 확인받아 main 에 머지한다
  repo.git("checkout", "--quiet", "other")
  repo.file(SPEC, edit("확인: 2026-11-02", "확인: 2026-11-07", CHANGED))
  commit(repo, "confirmed on main")
  publish(repo)
  repo.git("checkout", "--quiet", "feature")
  // 가짜 git 은 양쪽이 바꾼 파일을 합치지 못해, 합친 내용으로 부모가 둘인 커밋을 직접 만든다
  const ours = repo.git("rev-parse", "HEAD").trim()
  repo.file(SPEC, edit("| 반복해도 부작용 없음 |", "| 두 번째는 거부 |", edit("확인: 2026-11-02", "확인: 2026-11-07", CHANGED)))
  commit(repo, "resolved")
  const tree = repo.git("rev-parse", "HEAD^{tree}").trim()
  const merge = repo.git("commit-tree", tree, "-p", ours, "-p", "other", "-m", "merge main").trim()
  repo.git("reset", "--quiet", "--hard", merge)
  const result = check(repo)
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /REQ2: 사용자 확인 뒤/)
  assert.doesNotMatch(result.stdout, /REQ1/)
})

test("얕게 받아 확인한 커밋을 알 수 없으면 막지 않고 알린다", () => {
  const origin = confirmed()
  origin.file(SPEC, CHANGED)
  commit(origin, "review fix")
  const bare = tempDir("plan-history-bare-")
  git(bare, "init", "--quiet", "--bare", "-b", "main")
  origin.git("remote", "add", "origin", bare)
  origin.git("push", "--quiet", "origin", "feature:main")
  const clone = tempDir("plan-history-clone-")
  git(clone, "clone", "--quiet", "--depth", "1", bare, clone)
  const result = run([...FEATURE, SPEC], { cwd: clone })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stderr, /확인한 커밋을 Git 기록에서 찾지 못해/)
})

test("기준 브랜치를 알 수 없으면 막지 않고 알리며, --base 를 주면 실패한다", () => {
  const repo = new Repo("plan-history-", true)
  commit(repo, "base")
  const base = repo.git("rev-parse", "HEAD").trim()
  repo.file(SPEC, VALID_REQ)
  commit(repo, "confirm")
  repo.file(SPEC, CHANGED)
  commit(repo, "review fix")
  const unknown = check(repo)
  assert.equal(unknown.code, 0, unknown.stdout)
  assert.match(unknown.stderr, /경고\(기준 브랜치를 몰라 막지 않는다\. --base 를 준다\): [0-9]+행: REQ1/)
  assert.equal(check(repo, "--base", base).code, 1)
})

test("작업 브랜치에서 다시 확인받은 행을 지우거나 main 의 옛 답으로 되돌리면 실패한다", () => {
  const added = edit("| REQ2 | 멱등성 | 반복해도 부작용 없음 |\n", "| REQ2 | 멱등성 | 반복해도 부작용 없음 |\n| REQ3 | 알림 | 취소하면 알린다 |\n")
  const reconfirmed = added.replace("확인: 2026-11-02", "확인: 2026-11-05").replace("| 취소 권한 | 소유자만 |", "| 취소 권한 | 소유자와 관리자 |")
  const repo = confirmed()
  publish(repo)
  repo.file(SPEC, reconfirmed)
  commit(repo, "reconfirm")
  assert.equal(check(repo).code, 0, check(repo).stdout)
  repo.file(SPEC, reconfirmed.replace("| REQ3 | 알림 | 취소하면 알린다 |\n", "").replace("| 취소 권한 | 소유자와 관리자 |", "| 취소 권한 | 소유자만 |"))
  commit(repo, "revert")
  const result = check(repo)
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /^REQ3: 사용자 확인 뒤 요구사항 행이 빠졌다/m)
  assert.match(result.stdout, /DECISION1: 사용자 확인 뒤/)
})

test("확인 뒤 바꾼 스펙의 폴더를 옮겨 커밋해도 실패한다", () => {
  const repo = confirmed()
  repo.file(SPEC, CHANGED)
  commit(repo, "review fix")
  const moved = "docs/features/job-cancel/spec.md"
  repo.file(moved, CHANGED)
  repo.git("rm", "--quiet", SPEC)
  commit(repo, "rename")
  const result = repo.run(FEATURE, [moved])
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /REQ1: 사용자 확인 뒤/)
})

test("인라인 코드의 주석 여는 기호 뒤에 있는 행도 검사한다", () => {
  const before = edit("| 타 사용자는 거부 |", "| 본문의 `<!--` 는 그대로 둔다 |").replace("## 결정", "<!-- 작성 안내 -->\n## 결정")
  const repo = confirmed(before)
  repo.file(SPEC, before.replace("반복해도 부작용 없음", "두 번째는 거부"))
  const result = check(repo)
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /REQ2: 사용자 확인 뒤/)
})

test("스펙 안 기술 설계의 결정 답을 바꾸면 그 절의 옛 줄을 경고하고, 줄 끝에 주석이 있는 줄도 경고한다", () => {
  const inline = (answer: string) =>
    `${VALID_REQ}## 기술 설계\n### 검증 전략\nDECISION7 대로 저장을 확인한다. <!-- 메모 -->\n### 결정\n| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n| DECISION7 | 저장 방식 | ${answer} | 작성자 | 기존 관례 |\n`
  const repo = new Repo("plan-history-", true)
  repo.file(SPEC, inline("파일"))
  commit(repo, "base")
  publish(repo)
  repo.git("checkout", "--quiet", "-b", "feature")
  repo.file(SPEC, inline("메모리"))
  const result = check(repo)
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stderr, /spec\.md:[0-9]+: DECISION7 의 답이 바뀌었는데/)
})

test("양쪽에서 각각 다시 확인받은 변경을 합치면 통과하고, 확인 없이 되돌리면 실패한다", () => {
  const mine = CHANGED.replace("확인: 2026-11-02", "확인: 2026-11-05")
  const theirs = VALID_REQ.replace("| 멱등성 | 반복해도 부작용 없음 |", "| 멱등성 | 두 번째는 무시 |").replace("확인: 2026-11-02", "확인: 2026-11-07")
  const both = theirs.replace("| 타 사용자는 거부 |", "| 관리자만 거부 |")
  const repo = confirmed()
  repo.git("checkout", "--quiet", "-b", "other")
  repo.file(SPEC, theirs)
  commit(repo, "other reconfirm")
  repo.git("checkout", "--quiet", "feature")
  repo.file(SPEC, mine)
  commit(repo, "mine reconfirm")
  const ours = repo.git("rev-parse", "HEAD").trim()
  repo.file(SPEC, both)
  commit(repo, "resolved")
  const merge = repo.git("commit-tree", repo.git("rev-parse", "HEAD^{tree}").trim(), "-p", ours, "-p", "other", "-m", "merge").trim()
  repo.git("reset", "--quiet", "--hard", merge)
  assert.equal(check(repo).code, 0, check(repo).stdout)
  repo.file(SPEC, theirs)
  const reverted = check(repo)
  assert.equal(reverted.code, 1, reverted.stdout + reverted.stderr)
  assert.match(reverted.stdout, /REQ1: 사용자 확인 뒤/)
})

test("기준 브랜치에 없는 새 스펙도 확인 뒤 결정의 답을 바꾸면 옛 줄을 경고한다", () => {
  const before = VALID_REQ.replace("| 타 사용자는 거부 |", "| DECISION2 의 응답을 준다 |")
  const repo = new Repo("plan-history-", true)
  repo.file("README.md", "x\n")
  commit(repo, "base")
  publish(repo)
  repo.git("checkout", "--quiet", "-b", "feature")
  repo.file(SPEC, before)
  commit(repo, "confirm")
  repo.file(SPEC, before.replace("| 반복 응답 | 200 |", "| 반복 응답 | 409 |"))
  const result = check(repo)
  assert.match(result.stderr, /spec\.md:[0-9]+: DECISION2 의 답이 바뀌었는데/)
})

test("설계에 같은 결정 번호가 있거나 다른 문서를 가리키는 줄은 스펙의 답이 바뀌어도 경고하지 않는다", () => {
  const table = "| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n| DECISION2 | 저장 방식 | 파일 | 작성자 | 기존 관례 |\n"
  const design = DESIGN.replace("없음: 기존 구조를 유지한다.\n", table).replace(
    "권한을 상태 변경 전에 검사한다.",
    "저장은 DECISION2 대로 한다.\n알림은 docs/features/notify/spec.md#DECISION1 을 따른다.\n응답은 스펙 DECISION2 를 따른다.",
  )
  const repo = confirmed(VALID_REQ, { [DESIGN_PATH]: design })
  repo.file(SPEC, VALID_REQ.replace("| 반복 응답 | 200 |", "| 반복 응답 | 409 |").replace("| 취소 권한 | 소유자만 |", "| 취소 권한 | 관리자만 |"))
  const stale = check(repo)
    .stderr.split("\n")
    .filter((line) => line.includes("답이 바뀌었는데") && line.includes("design.md"))
  assert.equal(stale.length, 1, stale.join("\n"))
})

// 결정 번호를 적은 요구사항 행과 설계 줄. 답을 바꾸기 전 내용을 main 에 머지해 둔다
const REFERENCING = VALID_REQ.replace("| 타 사용자는 거부 |", "| DECISION2 의 응답을 준다 |").replace("| 반복해도 부작용 없음 |", "| DECISION12 와 무관하다 |")
const STALE_DESIGN = DESIGN.replace("권한을 상태 변경 전에 검사한다.", "반복 취소는 200 을 낸다(스펙 DECISION2).")

function merged(): Repo {
  const repo = new Repo("plan-history-", true)
  repo.file(SPEC, REFERENCING)
  repo.file(DESIGN_PATH, STALE_DESIGN)
  commit(repo, "base")
  publish(repo)
  repo.git("checkout", "--quiet", "-b", "feature")
  return repo
}

const ANSWERED = REFERENCING.replace("| 반복 응답 | 200 |", "| 반복 응답 | 409 |")

test("결정의 답만 바꾸면 그 번호를 적은 옛 요구사항 행과 설계 줄을 줄 번호와 함께 경고하고 통과한다", () => {
  const repo = merged()
  repo.file(SPEC, ANSWERED)
  const line = (text: string, needle: string) => text.split("\n").findIndex((row) => row.includes(needle)) + 1
  for (const args of [[], ["--design", DESIGN_PATH]]) {
    const result = check(repo, ...args)
    assert.equal(result.code, 0, result.stdout)
    assert.ok(result.stderr.includes(`경고: ${SPEC}:${line(ANSWERED, "| REQ1 |")}: DECISION2 의 답이 바뀌었는데`), result.stderr)
    assert.ok(result.stderr.includes(`경고: ${DESIGN_PATH}:${line(STALE_DESIGN, "스펙 DECISION2")}: DECISION2 의 답이 바뀌었는데`), result.stderr)
    assert.doesNotMatch(result.stderr, /REQ2|DECISION12 의/)
    assert.equal(result.stderr.match(/옛 내용이 남았는지/g)?.length, 2)
  }
})

test("답을 바꾸며 함께 고친 줄과 답의 오타만 고친 결정은 경고하지 않는다", () => {
  const fixed = merged()
  fixed.file(SPEC, ANSWERED.replace("| DECISION2 의 응답을 준다 |", "| DECISION2 대로 409 를 준다 |"))
  fixed.file(DESIGN_PATH, STALE_DESIGN.replace("200 을 낸다", "409 를 낸다"))
  assert.doesNotMatch(check(fixed).stderr, /옛 내용이 남았는지/)

  const typo = merged()
  typo.file(SPEC, REFERENCING.replace("| 취소 권한 | 소유자만 |", "| 취소 권한 | 소유자 만 |"))
  assert.doesNotMatch(check(typo).stderr, /옛 내용이 남았는지/)
})

test("설계의 결정 답이 바뀌면 설계의 번호를 적은 줄만 경고하고 스펙 번호라고 밝힌 줄은 넘어간다", () => {
  const table = (answer: string) => `| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n| DECISION2 | 저장 방식 | ${answer} | 작성자 | 기존 관례 |\n`
  const design = (answer: string) =>
    DESIGN.replace("없음: 기존 구조를 유지한다.\n", table(answer)).replace("권한을 상태 변경 전에 검사한다.", "저장 방식은 DECISION2 를 따른다.\n응답은 스펙 DECISION1·DECISION2 를 따른다.")
  const repo = new Repo("plan-history-", true)
  repo.file(SPEC, VALID_REQ)
  repo.file(DESIGN_PATH, design("파일"))
  commit(repo, "base")
  publish(repo)
  repo.git("checkout", "--quiet", "-b", "feature")
  repo.file(DESIGN_PATH, design("메모리"))
  const result = check(repo, "--design", DESIGN_PATH)
  assert.equal(result.code, 0, result.stdout)
  assert.equal(result.stderr.match(/옛 내용이 남았는지/g)?.length, 1, result.stderr)
  const at =
    design("메모리")
      .split("\n")
      .findIndex((row) => row.startsWith("저장 방식은")) + 1
  assert.ok(result.stderr.includes(`${DESIGN_PATH}:${at}: DECISION2`), result.stderr)
})

test("결정 행을 빼면 그 번호를 적은 남은 줄을 경고한다", () => {
  const repo = merged()
  repo.file(SPEC, REFERENCING.replace("| DECISION2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 |\n", ""))
  const result = check(repo)
  assert.equal(result.code, 0, result.stdout)
  assert.equal(result.stderr.match(/DECISION2 의 답이 바뀌었는데/g)?.length, 2, result.stderr)
})

test("뜻 비교는 오타와 띄어쓰기를 같게 보고 숫자, 부정, 한 글자 낱말, 기호가 바뀌면 다르게 본다", () => {
  for (const [before, after] of [
    ["취소 이력을 조희한다", "취소 이력을 조회한다"],
    ["할수 있다", "할 수 있다"],
    ["**거부**한다.", "거부한다"],
    ["[문서](a.md) 를 본다", "[문서](b.md) 를 본다"],
    ["타 사용자의 조희를 거부한다", "타 사용자의 조회를 거부 한다"],
  ]) {
    assert.ok(sameMeaning(before, after), `${before} / ${after}`)
  }
  for (const [before, after] of [
    ["5분 안에", "6분 안에"],
    ["200", "201"],
    ["남긴다", "남기지 않는다"],
    ["취소할 수 있다", "취소할 수 없다"],
    ["1 이상", "1 이하"],
    ["안 보낸다", "못 보낸다"],
    ["3 ≥ n", "3 ≤ n"],
    ["공개한다", "비공개한다"],
    ["월 1회 보낸다", "일 1회 보낸다"],
    ["100ms 안에", "100s 안에"],
    ["10MB 까지", "10GB 까지"],
    ["GET 으로 받는다", "SET 으로 받는다"],
    ["알림 O", "알림 X"],
    ["-5 를 저장한다", "5 를 저장한다"],
    ["50% 를 쓴다", "50 를 쓴다"],
    ["1 000건", "1000건"],
    ["`http://localhost:8080` 만 허용", "`http://0.0.0.0:80` 만 허용"],
    ["https://a.example.com에만 보낸다", "https://a.example.com에도 보낸다"],
    ["`__tests__` 폴더는 뺀다", "`tests` 폴더는 뺀다"],
    ["`__init__.py` 만 읽는다", "`init.py` 만 읽는다"],
    ["__init__.py 만 읽는다", "init.py 만 읽는다"],
    ["`**/.env` 는 막는다", "`/.env` 는 막는다"],
    ["**/a 와 **/b", "/a 와 /b"],
    ["`src/**` 만 허용", "`src/` 만 허용"],
    ["`..` 는 거부한다", "`.` 는 거부한다"],
    ["삼일 뒤 삭제한다", "사일 뒤 삭제한다"],
    ["일주일 보관한다", "이주일 보관한다"],
  ]) {
    assert.ok(!sameMeaning(before, after), `${before} / ${after}`)
  }
})

test("git 저장소가 아닌 폴더의 스펙은 비교하지 않는다", () => {
  const repo = new Repo("plan-history-")
  repo.file(SPEC, VALID_REQ)
  const result = check(repo)
  assert.equal(result.code, 0, result.stdout)
  assert.equal(result.stderr, "")
})
