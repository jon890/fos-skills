// find_axis_candidates 가 아직 필요한 문장을 지우라고 하거나, 이미 있는 수단을 없다고 하던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { chmodSync } from "node:fs"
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
    assert.deepEqual(verdicts("`git push` 를 실행하지 않는다.\n", deny("Bash(git:*)")), ["1 제거"])
    assert.deepEqual(verdicts("# 제목\n설명이다.\n.env 파일은 읽지 않는다.\n", deny("Read(.env)")), ["3 제거"])
    assert.deepEqual(verdicts("config/production.yml 은 읽지 않는다.\n", deny("Read(./config/**)")), ["1 제거"])
  })
})

describe("금지 항목이 문장의 일부만 막으면 지우라고 하지 않는다", () => {
  const cases: [string, string, string[]][] = [
    ["대상이 둘인 문장", "`.env` 와 `config/prod.yml` 은 읽지 않는다.", ["Read(.env)"]],
    ["백틱 없이 적은 대상", "package.json 과 pnpm-lock.yaml 은 수정하지 않는다.", ["Edit(package.json)"]],
    ["말로 적은 대상", "`.env` 와 고객 원본은 읽지 않는다.", ["Read(.env)"]],
    ["말로 적은 대상이 앞에 오는 문장", "로그 원문과 `.env` 는 읽지 않는다.", ["Read(.env)"]],
    ["말로 적은 항목이 있는 목록", "- 다음은 읽지 않는다\n  - `.env`\n  - 고객 원본", ["Read(.env)"]],
    ["금지한 것이 아닌 이름이 든 문장", "설정은 `.env` 에 두고 로그 원문은 읽지 않는다.", ["Read(.env)"]],
    ["이름을 예로만 든 문장", "로그 원문은 `.env` 처럼 읽지 않는다.", ["Read(.env)"]],
    ["금지 대상이 이름보다 앞에 오는 문장", "생성 파일은 `package.json` 을 보고 직접 수정하지 않는다.", ["Edit(package.json)"]],
    ["참고로 적은 이름", "`.env` 를 참고해 읽지 않는다.", ["Read(.env)"]],
    ["조건으로 적은 명령", "배포는 `npm test` 를 통과하기 전에 실행하지 않는다.", ["Bash(npm test:*)"]],
    ["이름 뒤의 동작이 때를 말하는 문장", "`package.json` 을 수정할 때 잠금 파일은 직접 수정하지 않는다.", ["Edit(package.json)"]],
    ["이름 뒤의 동작이 다른 대상을 꾸미는 문장", "`git push` 를 실행하는 스크립트는 돌리지 않는다.", ["Bash(git push:*)"]],
    ["이름 뒤의 금지형이 다른 대상을 꾸미는 문장", "`.env` 를 읽지 않는 스크립트의 로그는 읽지 않는다.", ["Read(.env)"]],
    ["금지형이 조건인 문장", "`package.json` 을 수정하지 않으면 잠금 파일도 수정하지 않는다.", ["Edit(package.json)"]],
    ["지난 일을 조건으로 적은 문장", "`package.json` 을 수정하지 않았다면 잠금 파일도 수정하지 않는다.", ["Edit(package.json)"]],
    ["반드시 하라는 문장", "`npm test` 를 실행하지 않으면 안 된다.", ["Bash(npm test:*)"]],
    ["반드시 하라는 목록", "- 다음은 읽지 않으면 안 된다\n  - `.env`", ["Read(.env)"]],
    ["앞에서 대상을 말한 문장 뒤의 이름 항목", "로그 원문은 읽지 않는다.\n- `.env`", ["Read(.env)"]],
    ["금지 문장 뒤의 설명 항목", "로그 원문은 읽지 않는다.\n- `.env` 는 예시 값을 담는다.", ["Read(.env)"]],
    ["금지 문장 뒤의 짧은 설명 항목", "로그 원문은 읽지 않는다.\n- `config/production.yml` 은 예시다.", ["Read(config/production.yml)"]],
    ["예외를 두는 문장", "`.env` 말고는 읽지 않는다.", ["Read(.env)"]],
    ["말로 덧붙인 대상", "`.env` 뿐 아니라 고객 원본도 읽지 않는다.", ["Read(.env)"]],
    ["인자가 붙은 명령", "`git push` 를 실행하지 않는다.", ["Bash(git push)"]],
    ["다른 동작도 금지한 문장", "`package.json` 은 읽지도 수정하지도 않는다.", ["Read(package.json)"]],
    ["하위 항목이 둘인 목록", "- 다음은 읽지 않는다\n  - `.env`\n  - `config/b.yml`", ["Read(.env)"]],
  ]
  for (const [name, rule, entries] of cases)
    test(name, () =>
      assert.deepEqual(
        verdicts(`${rule}\n`, deny(...entries)).filter((verdict) => verdict.endsWith("제거")),
        [],
      ),
    )

  test("금지하는 문장이 아닌 곳에 나온 대상", () => {
    assert.ok(!verdicts("코드를 고치기 전에 docs 를 읽는다. 생성 파일은 고치지 않는다.\n", deny("Edit(docs/**)")).includes("1 제거"))
  })

  test("항목 여럿이 문장의 대상을 모두 막으면 지운다", () => {
    assert.deepEqual(verdicts("`.env` 는 절대 직접 읽지 않는다.\n", deny("Read(.env)")), ["1 제거"])
    assert.ok(verdicts("다음 파일은 읽지 않는다.\n- `config/prod.yml`\n", deny("Read(config/prod.yml)")).some((verdict) => verdict.endsWith("제거")))
    assert.deepEqual(verdicts("`.env` 와 `config/prod.yml` 은 읽지 않는다.\n", deny("Read(.env)", "Read(config/**)")), ["1 제거"])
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
  for (const other of ["환경 변수 `FOO_MODE` 에 `true` 를 넣는다.\n", "환경 변수 `FOO_MODE` 는 `true` 로 켜 둔다.\n", "환경 변수에 `true` 를 넣는다. 이름은 `FOO_MODE` 로 둔다.\n"]) {
    assert.deepEqual(verdicts(other, { env: { FOO_MODE: "false" } }), ["1 보류"], other)
    assert.deepEqual(verdicts(other, { env: { FOO_MODE: "true" } }), ["1 제거"], other)
  }
})

test("환경 변수가 여럿이면 저마다의 값과 견주고, 설정 파일 이름은 값으로 읽지 않는다", () => {
  const rule = "환경 변수 `AAA_X` 를 0 으로, `BBB_X` 를 1 로 설정한다.\n"
  assert.deepEqual(verdicts(rule, { env: { AAA_X: "0", BBB_X: "1" } }), ["1 제거", "1 제거"])
  assert.deepEqual(verdicts(rule, { env: { AAA_X: "1", BBB_X: "1" } }), ["1 보류", "1 제거"])
  assert.deepEqual(verdicts("환경 변수 `AAA_X` 는 settings.json 으로 설정한다.\n", { env: { AAA_X: "1" } }), ["1 제거"])
})

test("환경 변수의 값을 다른 변수의 값이나 다른 문장의 낱말로 읽지 않는다", () => {
  const both = (AAA_X: string, BBB_X: string) => ({ env: { AAA_X, BBB_X } })
  assert.deepEqual(verdicts("환경 변수 `FOO_X` 를 1 로, `FOO` 를 0 으로 설정한다.\n", { env: { FOO_X: "1", FOO: "1" } }).sort(), ["1 보류", "1 제거"])
  assert.deepEqual(verdicts("환경 변수는 0 을 `AAA_X` 에, 1 을 `BBB_X` 에 넣는다.\n", both("1", "1")), ["1 보류", "1 보류"])
  assert.deepEqual(verdicts("환경 변수 `AAA_X` 와 `BBB_X` 를 0 으로 설정한다.\n", both("0", "0")), ["1 제거", "1 제거"])
  assert.deepEqual(verdicts('환경 변수 `AAA_X` 를 "0" 으로 설정한다.\n', { env: { AAA_X: "1" } }), ["1 보류"])
  assert.deepEqual(verdicts("환경 변수 `AAA_X` 의 값은 true 다. 전역 설정에 둔다.\n", { env: { AAA_X: "false" } }), ["1 보류"])
  assert.deepEqual(verdicts("환경 변수 `AAA_X` 를 설정한다. 값은 `true` 다.\n", { env: { AAA_X: "false" } }), ["1 보류"])
  assert.deepEqual(verdicts("환경 변수 `AAA_X` 를 설정한다. 이 값은 `orch` 가 읽는다.\n", { env: { AAA_X: "1" } }), ["1 제거"])
})

test("명령 전체의 경로를 따옴표로 감싼 훅도 찾는다", () => {
  const settings = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/secret-guard.ts"' }] }] } }
  assert.deepEqual(verdicts("비밀값을 출력하지 않는다.\n", settings), ["1 제거"])
})

test("실행 권한이 없는 git 훅은 돌지 않으므로 지우라고 하지 않고 이유와 함께 보류한다", () => {
  const check = (files: [name: string, mode: number][]) => {
    const r = new Repo("hc-axis-")
    r.file("rules.md", "커밋 메시지의 금지어는 검사로 막는다.\n")
    r.file("settings.json", "{}\n")
    for (const [name, mode] of files) chmodSync(r.file(`hooks/${name}`, "#!/bin/sh\n"), mode)
    return r.run("find_axis_candidates", ["--rules", "rules.md", "--settings", "settings.json", "--git-hooks", "hooks"]).stdout
  }
  const off = check([["commit-msg", 0o644]])
  assert.match(off, /git 훅:\nhooks\/commit-msg:1 훅 commit-msg \(실행 권한 없음\)\n/)
  assert.match(off, /판정: 보류\n안: .*실행 권한이 없어 git 이 돌리지 않는다.*\n근거: hooks\/commit-msg:1 훅 commit-msg \(실행 권한 없음\)\n등급: 추정/)
  assert.match(check([["commit-msg", 0o755]]), /판정: 제거\n/)
  // git 이 부르는 이름의 파일이 돌지 않으면 옆의 원본이 있어도 막지 못한다
  assert.match(
    check([
      ["commit-msg", 0o644],
      ["commit-msg.ts", 0o755],
    ]),
    /판정: 보류\n/,
  )
  // 확장자가 붙은 파일은 설치하기 전의 원본이다. 실행 권한은 설치할 때 붙는다
  assert.match(check([["commit-msg.ts", 0o644]]), /판정: 제거\n안: 문장을 지운다\. git 훅이 있다\n근거: hooks\/commit-msg\.ts:1 훅 commit-msg\n/)
})
