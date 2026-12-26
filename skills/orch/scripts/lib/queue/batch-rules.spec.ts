// 저장소가 묶기를 막는지 읽는 자리를 GitHub 의 가짜 응답으로 본다(묶음 머지 스펙 DECISION8). 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { APPROVAL_REQUIRED, MERGE_COMMIT_BLOCKED } from "../../core/batch.ts"
import { withGitHub } from "../github/port.ts"
import { readBatchRepo } from "./batch-rules.ts"

const REPO = "repos/owner/repo"
const RULES = `${REPO}/rules/branches/main?per_page=100`
const BRANCH = `${REPO}/branches/main`
const PROTECTION = `${BRANCH}/protection`
const open = { [REPO]: { default_branch: "main", allow_merge_commit: true }, [RULES]: [[]], [BRANCH]: { protected: false } }

// failures 는 그 endpoint 를 읽을 때 낼 stderr 다
function read(rest: Record<string, unknown>, failures: Record<string, string> = {}) {
  const memory = new MemoryGitHub({ rest: { ...open, ...rest } })
  memory.onEveryCall((method, args) => {
    const stderr = failures[String(args[1])]
    if (stderr) memory.failNext(method, { kind: "exit", code: 1, stderr })
  })
  const result = withGitHub(memory, () => readBatchRepo({ host: "github.com", slug: "owner/repo" }, "/repo"))
  return { result, asked: memory.calls.map((call) => String(call.args[1])) }
}

test("막는 규칙이 없으면 기본 브랜치를 돌려주고, 보호하지 않는 브랜치의 보호 설정은 묻지 않는다", () => {
  const { result, asked } = read({})
  assert.deepEqual(result, { ok: true, defaultBranch: "main", blocks: [] })
  assert.deepEqual(asked, [REPO, RULES, BRANCH])
})

test("저장소 설정, 저장소 규칙, 브랜치 보호 가운데 하나라도 막으면 까닭을 한 번씩 낸다", () => {
  const linear = [[], [{ type: "required_linear_history" }]]
  assert.deepEqual(read({ [REPO]: { default_branch: "main", allow_merge_commit: false }, [RULES]: linear }).result, { ok: true, defaultBranch: "main", blocks: [MERGE_COMMIT_BLOCKED] })
  const approval = { required_pull_request_reviews: { required_approving_review_count: 1 } }
  assert.deepEqual(read({ [BRANCH]: { protected: true }, [PROTECTION]: approval }).result, { ok: true, defaultBranch: "main", blocks: [APPROVAL_REQUIRED] })
  assert.deepEqual(read({ [BRANCH]: { protected: true }, [PROTECTION]: {} }).result, { ok: true, defaultBranch: "main", blocks: [] })
})

test("이름에 빗금이 든 기본 브랜치도 그 브랜치의 규칙을 묻는다", () => {
  const at = `${REPO}/branches/release%2F1`
  const { result } = read({ [REPO]: { default_branch: "release/1", allow_merge_commit: true }, [`${REPO}/rules/branches/release%2F1?per_page=100`]: [[]], [at]: { protected: false } })
  assert.deepEqual(result, { ok: true, defaultBranch: "release/1", blocks: [] })
})

for (const [name, rest, failures, what] of [
  ["저장소 설정 조회가 실패", {}, { [REPO]: "HTTP 500" }, "저장소 설정을"],
  ["머지 방식이 응답에 없음", { [REPO]: { default_branch: "main" } }, {}, "저장소 설정을"],
  ["저장소 규칙 조회가 실패", {}, { [RULES]: "HTTP 403: Forbidden" }, "저장소 규칙을"],
  ["저장소 규칙의 꼴이 다름", { [RULES]: [[{ kind: "x" }]] }, {}, "저장소 규칙을"],
  ["브랜치 조회가 실패", {}, { [BRANCH]: "HTTP 500" }, "브랜치 보호를"],
  ["보호 여부가 응답에 없음", { [BRANCH]: {} }, {}, "브랜치 보호를"],
  ["보호 설정을 읽을 권한이 없음", { [BRANCH]: { protected: true } }, { [PROTECTION]: "HTTP 403: Resource not accessible by integration" }, "브랜치 보호를"],
] as const) {
  test(`${name}이면 규칙이 없는 것으로 보지 않고 읽지 못했다고 알린다`, () => {
    const { result } = read(rest, failures)
    assert.equal(result.ok, false)
    if (!result.ok) assert.ok(result.error.startsWith(`${what} 읽지 못했다`), result.error)
  })
}

test("규칙을 쓸 수 없는 플랜이거나 브랜치 보호가 없다고 답하면 규칙이 없는 것이다", () => {
  const plan = "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)"
  assert.deepEqual(read({}, { [RULES]: plan }).result, { ok: true, defaultBranch: "main", blocks: [] })
  assert.deepEqual(read({ [BRANCH]: { protected: true } }, { [PROTECTION]: plan }).result, { ok: true, defaultBranch: "main", blocks: [] })
  assert.deepEqual(read({ [BRANCH]: { protected: true } }, { [PROTECTION]: "gh: Branch not protected (HTTP 404)" }).result, { ok: true, defaultBranch: "main", blocks: [] })
})
