// find_axis_candidates 가 아직 필요한 문장을 지우라고 하거나, 이미 있는 수단을 없다고 하던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { Repo } from "../tests/helpers.ts"

function verdicts(rules: string, settings: unknown): string[] {
  const r = new Repo("hc-axis-")
  r.file("rules.md", rules)
  r.file("settings.json", `${JSON.stringify(settings, null, 2)}\n`)
  const done = r.run("find_axis_candidates", ["--rules", "rules.md", "--settings", "settings.json"])
  assert.ok(done.code === 0 || done.code === 1, done.stderr)
  return [...done.stdout.matchAll(/대상: rules\.md:(\d+)\n축: .+\n판정: (.+)\n/g)].map((m) => `${m[1]} ${m[2]}`)
}
const deny = (...entries: string[]) => ({ permissions: { deny: entries } })

describe("권한 항목", () => {
  test("대상의 일부 낱말만 겹치는 금지 항목은 문장을 지우는 근거가 아니다", () => {
    assert.deepEqual(verdicts("config/production.yml 은 읽지 않는다.\n", deny("Read(config/local.yml)")), ["1 보류"])
    assert.deepEqual(verdicts("`kubectl delete` 실행 금지. 운영에서 실행하지 않는다.\n", deny("Bash(kubectl apply:*)")), ["1 보류"])
    assert.deepEqual(verdicts("`.env.local` 은 읽지 않는다.\n", deny("Read(.env)")), [])
    assert.deepEqual(verdicts("`git commit --amend` 를 실행하지 않는다.\n", deny("Bash(git commit)")), ["1 보류"])
  })

  test("대상과 동작이 같은 금지 항목은 실행과 수정 금지에서도 근거로 쓴다", () => {
    assert.deepEqual(verdicts("`kubectl apply` 를 실행하지 않는다.\n", deny("Bash(kubectl apply:*)")), ["1 제거"])
    assert.deepEqual(verdicts("package.json 은 수정하지 않는다.\n", deny("Edit(package.json)")), ["1 제거"])
    assert.deepEqual(verdicts("# 제목\n설명이다.\n.env 파일은 읽지 않는다.\n", deny("Read(.env)")), ["3 제거"])
    assert.deepEqual(verdicts("config/production.yml 은 읽지 않는다.\n", deny("Read(./config/**)")), ["1 제거"])
  })
})

describe("목록 항목", () => {
  test("다른 항목의 낱말을 합쳐 판정하지 않는다", () => {
    assert.deepEqual(verdicts("- 응답은 짧게 쓴다.\n- 코드 주석은 한국어로 쓴다.\n", { language: "korean" }), [])
    assert.deepEqual(verdicts("- 고객 로그 원문은 읽지 않는다.\n- `.env.local` 은 커밋하지 않는다.\n", deny("Read(.env.local)")), [])
    assert.deepEqual(verdicts("1. 자동 메모리에 학습 내용을 남긴다.\n2. npm 은 쓰지 않는다.\n", { autoMemoryEnabled: false }), ["1 보류"])
  })

  test("이어지는 줄과 하위 항목은 같은 항목으로 본다", () => {
    assert.deepEqual(verdicts("- 응답은\n  한국어로 쓴다.\n- 다른 항목\n", { language: "korean" }), ["2 제거"])
    assert.deepEqual(verdicts("- 응답\n  - 한국어로 쓴다.\n", { language: "korean" }), ["2 제거"])
  })

  test("목록에 바로 이어지는 앞 줄은 모든 항목에 걸린다", () => {
    const rules = "다음 파일은 읽지 않는다:\n- `config/a.yml`\n- `config/b.yml`\n"
    assert.deepEqual(verdicts(rules, deny("Read(config/a.yml)", "Read(config/b.yml)")), ["2 제거", "3 제거"])
    assert.deepEqual(verdicts("비밀값을 다루는 법:\n- 하나\n- 둘\n", {}), ["1 추가"])
  })
})

test("환경 변수의 값이 문장이 정한 값과 다르면 지우라고 하지 않는다", () => {
  const rule = "환경 변수 `MAX_THINKING_TOKENS` 를 0 으로 설정한다.\n"
  assert.deepEqual(verdicts(rule, { env: { MAX_THINKING_TOKENS: "31999" } }), ["1 보류"])
  assert.deepEqual(verdicts(rule, { env: { MAX_THINKING_TOKENS: "0" } }), ["1 제거"])
})

test("명령 전체의 경로를 따옴표로 감싼 훅도 찾는다", () => {
  const settings = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/secret-guard.ts"' }] }] } }
  assert.deepEqual(verdicts("비밀값을 출력하지 않는다.\n", settings), ["1 제거"])
})
