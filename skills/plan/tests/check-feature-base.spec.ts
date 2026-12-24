// check_feature 의 --base 경계 테스트. 임시 git 저장소에 예전 결정 행을 커밋하고, 그 뒤 바뀐 줄만 실패로 보는지 확인한다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { FEATURE, Repo, type Result, VALID_REQ } from "./helpers.ts"
// check_feature.ts 가 통과일 때 표준 출력에 내는 결과 요약 줄
const PASSED = "check_feature: 통과(종료 코드 0)\n"

const SPEC = "docs/features/cancel/spec.md"
// 이미 머지된 예전 행. 누가 칸 꼴이 지금 규칙과 다르다
const LEGACY = "| DECISION3 | 재시도 | 하지 않는다 | 코디네이터 2026-12-01 | 예전 형식 |\n"
const BAD_NEW = "| DECISION4 | 알림 | 보낸다 | 작성자(PR 리뷰 지적) | 새 행 |\n"
const GOOD_NEW = "| DECISION4 | 알림 | 보낸다 | 작성자 | 새 행 |\n"

// 예전 행이 든 스펙을 커밋한 저장소
function committed(spec = VALID_REQ + LEGACY): Repo {
  const repo = new Repo("plan-feature-base-", true)
  repo.file(SPEC, spec)
  repo.git("add", ".")
  repo.git("commit", "--quiet", "-m", "base")
  return repo
}

const check = (repo: Repo, ...args: string[]): Result => repo.run(FEATURE, [SPEC, ...args])

test("--base 를 주면 예전 줄의 누가 칸 위반은 경고로 낮추고 새 줄의 위반만 실패로 낸다", () => {
  const repo = committed()
  repo.file(SPEC, VALID_REQ + LEGACY + BAD_NEW)
  const bad = check(repo, "--base", "HEAD")
  assert.equal(bad.code, 1, bad.stdout)
  assert.match(bad.stdout, /DECISION4: 누가 칸/)
  assert.doesNotMatch(bad.stdout, /DECISION3/)
  assert.match(bad.stderr, /경고\(--base HEAD 에 이미 있던 줄\): DECISION3: 누가 칸/)

  repo.file(SPEC, VALID_REQ + LEGACY + GOOD_NEW)
  const good = check(repo, "--base", "HEAD")
  assert.equal(good.code, 0, good.stdout)
  assert.equal(good.stdout, PASSED)
  assert.match(good.stderr, /DECISION3: 누가 칸/)
})

test("원격 기준 브랜치가 없는 저장소에서 --base 를 주지 않으면 예전 줄의 위반도 실패로 낸다", () => {
  const repo = committed()
  repo.file(SPEC, VALID_REQ + LEGACY + GOOD_NEW)
  const result = check(repo)
  assert.equal(result.code, 1)
  assert.match(result.stdout, /DECISION3: 누가 칸/)
  assert.doesNotMatch(result.stderr, /이미 있던 줄/)
})

test("--base 를 줘도 예전 줄의 열린 답과 기준 커밋에 없던 새 문서의 위반은 실패로 남긴다", () => {
  const open = committed(VALID_REQ + "| DECISION3 | 재시도 | 미정 | 작성자 | 아직 안 정함 |\n")
  const openResult = check(open, "--base", "HEAD")
  assert.equal(openResult.code, 1)
  assert.match(openResult.stdout, /DECISION3: 답이 닫히지 않았다/)

  const fresh = committed(VALID_REQ)
  fresh.file("docs/features/retry/spec.md", VALID_REQ + LEGACY)
  const freshResult = fresh.run(FEATURE, ["docs/features/retry/spec.md", "--base", "HEAD"])
  assert.equal(freshResult.code, 1)
  assert.match(freshResult.stdout, /DECISION3: 누가 칸/)
})

test("--base 를 줘도 구분 줄을 지워 새로 생긴 표 모양 위반은 실패로 내고, 기준 문서에 있던 표 모양 위반만 경고로 낮춘다", () => {
  const separator = "| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n"
  const broken = committed(VALID_REQ)
  broken.file(SPEC, VALID_REQ.replace(separator, "| ID | 결정 | 답 | 누가 | 근거 |\n"))
  const brokenResult = check(broken, "--base", "HEAD")
  assert.equal(brokenResult.code, 1, brokenResult.stdout)
  assert.match(brokenResult.stdout, /표 행이 머리 행과 구분 줄에서 떨어졌다/)

  const wide = "| DECISION3 | 재시도 | 하지 않는다 | 작성자 | 예전 근거 | 남은 칸 |\n"
  const legacy = committed(VALID_REQ + wide)
  legacy.file(SPEC, VALID_REQ + wide + GOOD_NEW)
  const legacyResult = check(legacy, "--base", "HEAD")
  assert.equal(legacyResult.code, 0, legacyResult.stdout)
  assert.match(legacyResult.stderr, /이미 있던 줄\): [0-9]+행: 표 칸 수가 머리 행과 다르다/)
})

test("--base 커밋을 찾지 못하면 사용 오류 2 로 끝낸다", () => {
  const result = check(committed(), "--base", "no-such-branch")
  assert.equal(result.code, 2)
  assert.match(result.stderr, /--base no-such-branch 커밋을 찾지 못했다/)
})

// 예전 행이 든 스펙이 원격 기준 브랜치(origin/HEAD)에 이미 있는 저장소
function published(): Repo {
  const repo = committed()
  repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD").trim())
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
  return repo
}

test("기준 브랜치에 이미 있는 스펙은 --base 를 주지 않아도 예전 줄의 위반을 경고로 낮추고 새 줄의 위반만 실패로 낸다", () => {
  const repo = published()
  const same = check(repo)
  assert.equal(same.code, 0, same.stdout)
  assert.equal(same.stdout, PASSED)
  assert.match(same.stderr, /경고\(--base origin\/main 에 이미 있던 줄\): DECISION3: 누가 칸/)

  repo.file(SPEC, VALID_REQ + LEGACY + BAD_NEW)
  const bad = check(repo)
  assert.equal(bad.code, 1, bad.stdout)
  assert.match(bad.stdout, /DECISION4: 누가 칸/)
  assert.doesNotMatch(bad.stdout, /DECISION3/)
})

test("기준 브랜치에 없는 새 스펙은 --base 를 주지 않으면 모든 줄의 위반을 실패로 낸다", () => {
  const repo = published()
  repo.file("docs/features/retry/spec.md", VALID_REQ + LEGACY)
  repo.git("add", ".")
  repo.git("commit", "--quiet", "-m", "new spec on branch")
  const result = repo.run(FEATURE, ["docs/features/retry/spec.md"])
  assert.equal(result.code, 1)
  assert.match(result.stdout, /DECISION3: 누가 칸/)
  assert.doesNotMatch(result.stderr, /이미 있던 줄/)
})

test("기준 브랜치에 이미 있는 스펙이어도 열린 답은 --base 없이 실패로 남긴다", () => {
  const repo = published()
  repo.file(SPEC, `${VALID_REQ}| DECISION3 | 재시도 | 미정 | 작성자 | 아직 안 정함 |\n`)
  const result = check(repo)
  assert.equal(result.code, 1)
  assert.match(result.stdout, /DECISION3: 답이 닫히지 않았다/)
})

test("주 checkout 에서 worktrees/ 아래 워크트리의 스펙을 검사해도 새 줄의 위반을 실패로 낸다", () => {
  const repo = published()
  repo.git("worktree", "add", "--quiet", "-b", "feature", "worktrees/feature")
  const spec = `worktrees/feature/${SPEC}`
  repo.file(spec, VALID_REQ + LEGACY + BAD_NEW)
  for (const args of [[], ["--base", "origin/main"]]) {
    const result = repo.run(FEATURE, [spec, ...args])
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /DECISION4: 누가 칸/)
    assert.doesNotMatch(result.stdout, /DECISION3/)
  }
})

test("--base 를 줘도 주석을 풀어 드러난 행의 위반은 새 줄로 보고, 주석만 고친 예전 행은 경고로 낮춘다", () => {
  const hidden = committed(VALID_REQ + "<!--\n" + LEGACY + "-->\n")
  hidden.file(SPEC, VALID_REQ + LEGACY)
  const shown = check(hidden, "--base", "HEAD")
  assert.equal(shown.code, 1, shown.stdout)
  assert.match(shown.stdout, /DECISION3: 누가 칸/)

  const noted = committed(VALID_REQ + LEGACY)
  noted.file(SPEC, `${VALID_REQ + LEGACY}<!-- 메모 -->\n`)
  const kept = check(noted, "--base", "HEAD")
  assert.equal(kept.code, 0, kept.stdout)
  assert.match(kept.stderr, /DECISION3: 누가 칸/)
})
