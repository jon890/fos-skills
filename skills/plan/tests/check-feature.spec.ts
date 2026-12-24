// check_feature 의 명령 경계 테스트. 스펙, 기술 설계, 계획 index, 인수 검증 계획의 형식과 연결을 임시 저장소의 파일로 검사한다.
// 옛 test_feature_contract, test_technical_design_contract, test_verification_plan 사례를 명령의 종료 코드와 stdout 줄로 본다.

import assert from "node:assert/strict"
import { existsSync, readFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { LENGTH_LIMITS, PREREQUISITE_STARTS, VERIFICATION_TIMINGS } from "../scripts/check_feature.ts"
import { DESIGN, FEATURE, Repo, SKILL_DIR, type Result, UNCONFIRMED, VALID, VALID_REQ } from "./fixtures.ts"
// check_feature.ts 가 통과일 때 표준 출력에 내는 결과 요약 줄
const PASSED = "check_feature: 통과(종료 코드 0)\n"

const ROOT = join(SKILL_DIR, "..", "..")

const SPEC = "docs/features/cancel/spec.md"
const DESIGN_PATH = "docs/features/cancel/design.md"
const SAMPLE = readFileSync(join(SKILL_DIR, "templates", "verification-plan.md"), "utf8")

type Plan = Record<string, unknown>

function feature(spec = VALID): Repo {
  const repo = new Repo("plan-feature-")
  repo.file(SPEC, spec)
  return repo
}

const check = (repo: Repo, ...args: string[]): Result => repo.run(FEATURE, args)
const plan = (updates: Plan = {}): Plan => ({ spec: SPEC, requirements: ["R1"], phases: [{ requirements: ["R1"] }], ...updates })

// 계획 index 를 쓰고 `--plan` 으로 검사한다
function checkPlan(repo: Repo, data: Plan, ...flags: string[]): Result {
  repo.file("index.json", JSON.stringify(data))
  return check(repo, SPEC, "--plan", "index.json", ...flags)
}

const lines = (r: Result) => r.stdout.split("\n").filter(Boolean)

test("스펙 표의 소스 경로, 줄 번호와 코드 개수는 경고만 낸다", () => {
  const spec = VALID_REQ.replace("| 권한 | 타 사용자는 거부 |", "| `src/jobs/` 아래에서 확인 | `CancelService.java` 의 123번째 줄을 읽는다 |").replace(
    "| 반복 응답 | 200 | 작성자 | 기존 멱등 관례 |",
    "| 1,336곳 변경 | `Job.java` 와 12개 파일을 고친다 | 작성자 | 기존 `cancel.ts` 의 동작을 따른다 |",
  )
  for (const flags of [[], ["--draft"]]) {
    const result = check(feature(spec), SPEC, ...flags)
    assert.equal(result.code, 0)
    assert.equal(result.stdout, PASSED)
    assert.match(result.stderr, /경고: REQ1 요구사항 칸의 소스 경로/)
    assert.match(result.stderr, /경고: REQ1 인수 조건 칸의 .*줄 번호/)
    assert.match(result.stderr, /경고: DECISION2 결정 칸의 코드 개수/)
    assert.match(result.stderr, /경고: DECISION2 답 칸의 .*코드 개수/)
    assert.match(result.stderr, /경고: DECISION2 근거 칸의 소스 경로/)
  }
  const invalid = check(feature(spec.replace("| REQ2 |", "| REQ1 |")), SPEC)
  assert.equal(invalid.code, 1)
  assert.match(invalid.stdout, /요구사항 ID 중복/)
})

test("스펙과 설계의 본문이 기준 분량을 넘으면 경고만 내고, 주석과 링크 주소와 넘길 예외는 세지 않는다", () => {
  const long = (limit: number) => "가".repeat(limit)
  const over = check(feature(VALID_REQ.replace("## 범위\n", `## 범위\n${long(LENGTH_LIMITS.스펙)}\n`)), SPEC)
  assert.equal(over.code, 0)
  assert.match(over.stderr, /경고: 스펙 본문이 [0-9]+자로 기준 2000자를 넘는다/)
  const ignored = `<!-- ${long(2000)} -->\n[근거](docs/${long(2000)}.md)\n`
  const within = check(feature(`${VALID_REQ.replace("## 범위\n", `## 범위\n${ignored}`)}\n## 설계로 넘길 것\n- ${long(2000)}\n`), SPEC)
  assert.equal(within.code, 0)
  assert.doesNotMatch(within.stderr, /스펙 본문이/)
  const repo = feature(VALID_REQ)
  repo.file(DESIGN_PATH, DESIGN.replace("## 책임과 경계\n", `## 책임과 경계\n${long(LENGTH_LIMITS["기술 설계"])}\n`))
  assert.match(check(repo, SPEC, "--design", DESIGN_PATH).stderr, /경고: 기술 설계 본문이 [0-9]+자로 기준 4000자를 넘는다/)
})

test("스펙의 넘길 예외는 설계를 함께 검사할 때 남아 있으면 실패하고, 스펙만 볼 때는 통과한다", () => {
  const repo = feature(`${VALID_REQ}\n## 설계로 넘길 것 (필요할 때만)\n<!-- 안내 -->\n- 동시에 취소하면 먼저 저장된 쪽을 따른다.\n`)
  repo.file(DESIGN_PATH, DESIGN)
  assert.equal(check(repo, SPEC).code, 0)
  const left = check(repo, SPEC, "--design", DESIGN_PATH)
  assert.equal(left.code, 1)
  assert.match(left.stdout, /「설계로 넘길 것」 이 남아 있다/)
  repo.file(SPEC, `${VALID_REQ}\n## 설계로 넘길 것\n<!-- 안내 -->\n\n<!--\n## 설계로 넘길 것\n- 예시\n-->\n`)
  assert.doesNotMatch(check(repo, SPEC, "--design", DESIGN_PATH).stdout, /설계로 넘길 것/)
})

test("화면에 보일 줄 수 범위와 개수는 허용하고 파일의 줄 번호는 경고한다", () => {
  const spec = VALID_REQ.replace("| 권한 | 타 사용자는 거부 |", "| 이렇게 할게요 단계 2~4줄 | 화면에 3줄을 보여 준다 |").replace(
    "| 반복 응답 | 200 | 작성자 | 기존 멱등 관례 |",
    "| 이렇게 할게요 단계 2~4줄 | 최대 4줄 | 작성자 | 화면에 항상 3줄을 보여 준다 |",
  )
  const result = check(feature(spec), SPEC, "--draft")
  assert.equal(result.code, 0, result.stdout)
  assert.equal(result.stderr, "")
  for (const reference of ["`src/cancel.ts:42`", "`:42`", "`src/cancel.ts#L42`"]) {
    const actual = check(feature(spec.replace("화면에 3줄을 보여 준다", reference)), SPEC, "--draft")
    assert.match(actual.stderr, /경고: REQ1 인수 조건 칸의 .*줄 번호/)
  }
})

test("동작 한도와 결정 근거의 날짜가 붙은 실측 및 링크는 경고하지 않는다", () => {
  const spec = VALID_REQ.replace("| 권한 | 타 사용자는 거부 |", "| 최대 1000개 파일을 받는다 | 1000개 파일까지 저장하고 넘으면 거부한다 |")
    .replace("기존 멱등 관례", "2026-12-01 실측 1,336곳. [`src/cancel.ts` 12번째 줄](https://example.org/blob/abc/src/cancel.ts#L12)을 참고한다")
    .replace("## 설계\n", "## 설계\n`src/cancel.ts` 의 12번째 줄을 고친다.\n")
  assert.equal(check(feature(spec), SPEC).stderr, "")
  for (const date of ["2026-12-01 기준", "실측", "2026-02-30 실측"]) {
    const result = check(feature(spec.replace("2026-12-01 실측", date)), SPEC)
    assert.match(result.stderr, /경고: DECISION2 근거 칸의 코드 개수/)
  }
  const result = check(feature(spec.replace("반복 응답", "2026-12-01 실측 1,336곳")), SPEC)
  assert.match(result.stderr, /경고: DECISION2 결정 칸의 코드 개수/)
})

test("스펙의 지금 동작 절, 고칠 문서 목록 절과 절 본문의 코드 경로는 경고만 낸다", () => {
  const spec = VALID_REQ.replace("소유자의 작업\n", "소유자의 작업. `web/src/run/cancel.ts` 화면을 고친다\n")
    .replace("## 목표\n작업 취소\n", "## 목표\n작업 취소. `CancelService.java:42` 를 따른다\n")
    .replace("## 요구사항과 인수 조건\n", "## 요구사항과 인수 조건\n참조는 `src/cancel` 에 있다.\n")
    .replace(
      "## 결정\n",
      "## 지금 동작(2026-12-01 main)\n화면은 `web/src/run/cancel.ts` 다\n## 다른 스펙의 결정 변경\n| 문서 | 바꿀 내용 |\n| --- | --- |\n| [ADR-3](../../adr/003-cancel.md) | 지금 규칙 추가 |\n## 결정\n",
    )
  for (const flags of [[], ["--draft"]]) {
    const result = check(feature(spec), SPEC, ...flags)
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stderr, /경고: 「범위」 절의 코드 경로\(web\/src\/run\/cancel\.ts\)/)
    assert.match(result.stderr, /경고: 「목표」 절의 코드 경로\(CancelService\.java:42\)/)
    assert.match(result.stderr, /경고: 「요구사항과 인수 조건」 절의 코드 경로\(src\/cancel\)/)
    assert.match(result.stderr, /경고: 「지금 동작\(2026-12-01 main\)」 절은 스펙에 두지 않는다/)
    assert.match(result.stderr, /경고: 「다른 스펙의 결정 변경」 절은 스펙에 두지 않는다/)
    assert.doesNotMatch(result.stderr, /「지금 동작\(2026-12-01 main\)」 절의 코드 경로/)
  }
})

test("다른 문서로 가는 링크, 문서 경로, 기술 설계 절의 코드 경로는 경고하지 않는다", () => {
  const spec = VALID_REQ.replace(
    "소유자의 작업\n",
    "소유자의 작업. 다른 기능의 [취소 스펙](../retry/spec.md#결정)의 DECISION2 가 바뀐다. `docs/domain/job.md` 의 RULE1 을 따른다\n<!-- 예: src/run/cancel.ts -->\n",
  ).replace("## 설계\n", "## 기술 설계\n`src/cancel.ts` 의 12번째 줄과 `cancel.ts:12` 를 고친다.\n## 설계\n`src/cancel.ts` 를 고친다.\n")
  assert.equal(check(feature(spec), SPEC).stderr, "")
})

test("도메인 규칙 변경은 확정돼야 하고 draft 는 기다릴 수 있다", () => {
  const table =
    "\n## 도메인 규칙 변경\n| 규칙 | 바꿀 내용 | 결정 상태 | 제안자 | 확정 근거 | 외부 검토 |\n| --- | --- | --- | --- | --- | --- |\n| docs/domain/jobs.md RULE1 | 분류 변경 | 확인 대기 | 기획 | 사용자 확인 예정 | 기획 확인 대기 |\n"
  const run = (text: string, ...flags: string[]) => check(feature(text), SPEC, ...flags).code
  assert.equal(run(VALID + table), 1)
  assert.equal(run(VALID + table, "--draft"), 0)
  const confirmed = table.replace("확인 대기 | 기획", "확정 | 기획").replace("사용자 확인 예정", "사용자 2026-11-04")
  assert.equal(run(VALID + confirmed), 0)
  assert.equal(run(VALID + confirmed.replace("사용자 2026-11-04", "없음")), 1)
  assert.equal(run(VALID + "\n## 도메인 규칙 변경\n도메인 규칙 변경 없음: 기존 규칙 유지"), 0)
})

test("RULE ID 는 번호 형식과 하이픈 형식을 모두 받는다", () => {
  const table = (id: string) =>
    `\n## 도메인 규칙 변경\n| 규칙 | 바꿀 내용 | 결정 상태 | 제안자 | 확정 근거 | 외부 검토 |\n| --- | --- | --- | --- | --- | --- |\n| docs/domain/subject.md ${id} | 분류 변경 | 확정 | 기획 | 사용자 2026-11-04 | 해당 없음 |\n`
  for (const id of ["RULE1", "RULE-SUBJECT-039", "RULE-JOB-LIMIT"]) assert.equal(check(feature(VALID + table(id)), SPEC).code, 0, id)
  assert.equal(check(feature(VALID + table("RULEX")), SPEC).code, 1)
})

test("PR 하나는 기능의 요구사항을 모두 갖지 않아도 된다", () => {
  assert.equal(checkPlan(feature(), plan()).code, 0)
})

test("모르는 요구사항과 배정하지 않은 요구사항은 막는다", () => {
  for (const data of [plan({ requirements: ["R3"] }), plan({ requirements: ["R1", "R2"] }), plan({ phases: [{ requirements: ["R2"] }] })]) {
    assert.equal(checkPlan(feature(), data).code, 1, JSON.stringify(data))
  }
})

test("다른 기능의 같은 ID 는 섞이지 않는다", () => {
  const repo = feature()
  repo.file("docs/features/memory/spec.md", VALID)
  repo.file("index.json", JSON.stringify(plan()))
  const r = check(repo, "docs/features/memory/spec.md", "--plan", "index.json")
  assert.equal(r.code, 1)
  assert.ok(r.stdout.includes("검사한 스펙과 계획의 spec 이 다르다"), r.stdout)
})

test("예시 코드 블록은 실제 계약이 되지 않는다", () => {
  assert.equal(check(feature("```markdown\n" + VALID + "\n```"), SPEC).code, 1)
})

test("중복 ID 와 닫히지 않은 결정은 실패한다", () => {
  const cases = [
    VALID.replace("| R2 |", "| R1 |"),
    VALID.replace("| 소유자만 |", "| 미정 |"),
    VALID.replace("| 200 |", "| TBD |"),
    VALID.replace("| 소유자만 |", "|  |"),
    VALID.replace("| D2 |", "| D1 |"),
    VALID.replace("| 작성자 |", "| worker |"),
    VALID.replace("| 기존 멱등 관례 |", "|  |"),
    VALID.replace("타 사용자는 거부", ""),
  ]
  for (const text of cases) assert.equal(check(feature(text), SPEC).code, 1, text)
})

test("꼴이 틀린 REQ·DECISION ID 는 건너뛰지 않고 draft 와 확인 뒤 검사 모두 막는다", () => {
  for (const bad of ["REQ1A", "REQ-1", "REQ01"]) {
    const spec = VALID_REQ.replace("| REQ2 |", `| ${bad} |`)
    for (const flags of [[], ["--draft"]]) {
      const r = check(feature(spec), SPEC, ...flags)
      assert.equal(r.code, 1, `${bad} ${flags}`)
      assert.match(r.stdout, new RegExp(`ID 꼴이 틀렸다: ${bad}\\..*REQ9`), bad)
    }
  }
  for (const bad of ["DECISION2b", "DECISION-2", "DECISION02"]) {
    for (const flags of [[], ["--draft"]]) {
      const r = check(feature(VALID_REQ.replace("| DECISION2 |", `| ${bad} |`)), SPEC, ...flags)
      assert.equal(r.code, 1, `${bad} ${flags}`)
      assert.match(r.stdout, new RegExp(`ID 꼴이 틀렸다: ${bad}\\..*DECISION9`), bad)
    }
  }
  for (const good of [VALID, VALID_REQ, VALID.replace("| R2 |", "| REQ2 |").replace("| D2 |", "| DECISION3 |").replace("| D1 |", "| D4 |")]) {
    for (const flags of [[], ["--draft"]]) assert.equal(check(feature(good), SPEC, ...flags).code, 0, flags.join())
  }
})

function lineNo(text: string, needle: string): number {
  const found = text.split("\n").findIndex((line) => line.includes(needle))
  assert.ok(found >= 0, needle)
  return found + 1
}

test("스펙의 다른 절에 붙인 요구사항과 결정 행은 줄 번호와 함께 실패한다", () => {
  for (const [base, req, decision] of [
    [VALID_REQ, "REQ9", "DECISION9"],
    [VALID, "R9", "D9"],
  ]) {
    const orphan = `| ${decision} | 추가 결정 | 유지 | 작성자 | 근거 |`
    const misplaced = `| ${req} | 추가 요구사항 | 조건 |`
    const spec = `${base}\n## 도메인 규칙 변경\n도메인 규칙 변경 없음: 기존 동작 유지\n${orphan}\n\n## 참고\n| ID | 항목 | 조건 |\n| --- | --- | --- |\n${misplaced}\n`
    const result = check(feature(spec), SPEC, "--draft")
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, new RegExp(`${lineNo(spec, orphan)}행: ${decision}: 「결정」`))
    assert.match(result.stdout, new RegExp(`${lineNo(spec, misplaced)}행: ${req}: 「요구사항과 인수 조건」`))
  }
})

test("ADR 연결 표의 결정 참조는 허용하고 머리에서 떨어지면 줄 번호를 알린다", () => {
  const reference = "| DECISION2 | architecture | ADR 참고 | 이 스펙 |"
  const spec = `${VALID_REQ}\n## 결정 기록 연결 (필요할 때만)\n| 결정 | 종류 | 선택 이유를 남길 ADR | 현재 규칙의 원본 |\n| --- | --- | --- | --- |\n`
  const attached = check(feature(spec + reference), SPEC)
  assert.equal(attached.code, 0, attached.stdout)
  const detached = spec + "\n" + reference
  const result = check(feature(detached), SPEC, "--draft")
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, new RegExp(`${lineNo(detached, reference)}행: DECISION2:`))
})

test("스펙 안 기술 설계의 검증 표에서 요구사항을 참조할 수 있다", () => {
  const spec = `${VALID_REQ}\n## 기술 설계\n### 검증 전략\n\n| 요구사항 | 확인 |\n| --- | --- |\n| REQ2 | 반복해서 호출한다 |\n`
  const result = check(feature(spec), SPEC)
  assert.equal(result.code, 0, result.stdout)
})

test("스펙 안 검증 전략 표는 머리 칸 이름이 요구사항이 아니어도 REQ 행을 참조로 받는다", () => {
  for (const head of ["대상", "항목", "검증 대상"]) {
    const spec = `${VALID_REQ}\n## 기술 설계\n### 검증 전략\n\n| ${head} | 확인 |\n| --- | --- |\n| REQ2 | 반복해서 호출한다 |\n`
    const result = check(feature(spec), SPEC)
    assert.equal(result.code, 0, `머리 칸 ${head}: ${result.stdout}`)
  }
})

test("스펙 안 기술 설계의 검증 전략 밖 표에 쓴 REQ 행은 여전히 요구사항 표로 옮기라고 실패한다", () => {
  const row = "| REQ2 | 반복해서 호출한다 |"
  const spec = `${VALID_REQ}\n## 기술 설계\n### 책임과 경계\n\n| 대상 | 확인 |\n| --- | --- |\n${row}\n`
  const result = check(feature(spec), SPEC)
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, new RegExp(`${lineNo(spec, row)}행: REQ2: 「요구사항과 인수 조건」`))
})

test("한 줄에 붙은 요구사항·결정 행과 머리 행과 다른 칸 수는 줄 번호와 함께 실패한다", () => {
  const cases = [
    VALID_REQ.replace("| DECISION2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 |", "| DECISION2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 || DECISION3 | 추가 | 유지 | 작성자 | 근거 |"),
    VALID_REQ.replace("| REQ2 | 멱등성 | 반복해도 부작용 없음 |", "| REQ2 | 멱등성 | 반복해도 부작용 없음 || REQ3 | 추가 | 조건 |"),
    VALID.replace("| D2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 |", "| D2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 || D3 | 추가 | 유지 | 작성자 | 근거 |"),
    VALID.replace("| R2 | 멱등성 | 반복해도 부작용 없음 |", "| R2 | 멱등성 | 반복해도 부작용 없음 || R3 | 추가 | 조건 |"),
  ]
  for (const spec of cases) {
    const r = check(feature(spec), SPEC, "--draft")
    assert.equal(r.code, 1, r.stdout)
    const line = spec.split("\n").find((row) => row.includes("||")) ?? ""
    assert.match(r.stdout, new RegExp(`${lineNo(spec, "||")}행: 표 칸 수가 머리 행과 다르다`))
    assert.match(r.stdout, new RegExp(`${lineNo(spec, "||")}행: 한 줄에 다음 표 행이 붙었다\\(${line.match(/\|\|\s*(?:DECISION|REQ|D|R)[1-9][0-9]*\s*\|/)?.[0].replace(/[|]/g, "\\|")}\\)`))
  }
  for (const [spec, needle] of [
    [VALID_REQ.replace("| DECISION2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 |", "| DECISION2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 | 더 |"), "더 |"],
    [VALID_REQ.replace("| REQ2 | 멱등성 | 반복해도 부작용 없음 |", "| REQ2 | 멱등성 |"), "멱등성 |"],
  ] as const) {
    const r = check(feature(spec), SPEC, "--draft")
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, new RegExp(`${lineNo(spec, needle)}행: 표 칸 수가 머리 행과 다르다`))
    assert.doesNotMatch(r.stdout, /한 줄에 다음 표 행이 붙었다/)
  }
})

test("인라인 코드와 이스케이프한 파이프는 칸 수로 세지 않고 코드 블록의 붙은 행은 통과한다", () => {
  const passes = [
    VALID_REQ.replace("| REQ1 | 권한 | 타 사용자는 거부 |", "| REQ1 | `a|b` 권한 | 타 사용자는 `x|y` 거부 |"),
    VALID_REQ.replace("| REQ1 | 권한 | 타 사용자는 거부 |", "| REQ1 | ``a|b`` 권한 | 타 사용자는 거부 |"),
    VALID_REQ.replace("| REQ1 | 권한 | 타 사용자는 거부 |", "| REQ1 | a \\| b 권한 | 타 사용자는 거부 |"),
    VALID_REQ.replace("| DECISION2 | 반복 응답 | 200 | 작성자 | 기존 멱등 관례 |", "| DECISION2 | `|| DECISION9 |` 예시 | 200 | 작성자 | 기존 멱등 관례 |"),
    VALID_REQ.replace("## 결정\n", "## 결정\n```md\n| DECISION9 | 예시 | 예시 | 예시 | 예시 || DECISION8 | 예시 | 예시 | 예시 | 예시 |\n```\n"),
  ]
  for (const spec of passes) assert.equal(check(feature(spec), SPEC).code, 0, spec)

  const design = DESIGN.replace("| REQ1 | 작업 모듈이 권한을 검사한다 |", "| REQ1 | `a|b` 를 검사한다 |").replace(
    "| REQ2 | 조건부 상태 갱신을 사용한다 |",
    "| REQ2 | 조건부 상태 갱신을 사용한다 || REQ3 | 다른 방법 |",
  )
  const requirement = check(designRepo(VALID_REQ, design), SPEC, "--design", DESIGN_PATH, "--draft")
  assert.equal(requirement.code, 1, requirement.stdout)
  assert.match(requirement.stdout, new RegExp(`${lineNo(design, "|| REQ3")}행: 한 줄에 다음 표 행이 붙었다`))

  const decisions = "| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n| DECISION1 | 저장소 | 기존 DB | 작성자 | 관례 || DECISION2 | 추가 | 유지 | 작성자 | 근거 |"
  const decisionDesign = DESIGN.replace("없음: 기존 구조를 유지한다.", decisions)
  const decision = check(designRepo(VALID_REQ, decisionDesign), SPEC, "--design", DESIGN_PATH, "--draft")
  assert.equal(decision.code, 1, decision.stdout)
  assert.match(decision.stdout, new RegExp(`${lineNo(decisionDesign, "|| DECISION2")}행: 표 칸 수가 머리 행과 다르다`))

  const nested = decisionDesign
    .split("\n")
    .slice(1)
    .map((row) => (row.startsWith("## ") ? `### ${row.slice(3)}` : row))
    .join("\n")
  const inline = `${VALID_REQ}\n## 기술 설계\n${nested}`
  const embedded = check(feature(inline), SPEC, "--design", SPEC, "--draft")
  assert.equal(embedded.code, 1, embedded.stdout)
  assert.match(embedded.stdout, new RegExp(`${lineNo(inline, "|| DECISION2")}행: 한 줄에 다음 표 행이 붙었다`))
})

test("올바른 스펙과 위임한 결정은 통과한다", () => {
  assert.equal(check(feature(), SPEC).code, 0)
  assert.equal(check(feature(VALID.replace("| 작성자 |", "| 작성자(위임) |")), SPEC).code, 0)
})

test("사용자 날짜 뒤 괄호 설명은 스펙과 설계에서 받고 미확정 결정은 막는다", () => {
  const annotated = VALID.replace("사용자 2026-11-02 |", "사용자 2026-11-02 (설계 리뷰 뒤) |")
  assert.equal(check(feature(annotated), SPEC).code, 0)
  const design = DESIGN.replace(
    "없음: 기존 구조를 유지한다.",
    "| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n| DECISION1 | 저장소 | 기존 DB | 사용자 2026-11-02 (리뷰 뒤) | 합의 |",
  )
  assert.equal(check(designRepo(VALID_REQ, design), SPEC, "--design", DESIGN_PATH).code, 0)
  for (const decider of [
    "사용자 대기",
    "사용자 2026-11-02 설명",
    "사용자 2026-11-02 ()",
    "작성자(임의)",
    "사용자 2026-11-02 (확인 대기)",
    "사용자 2026-11-02 (미정)",
    "사용자 2026-11-02 (TBD)",
    "사용자 2026-11-02 (tbd)",
  ]) {
    assert.equal(check(feature(VALID.replace("사용자 2026-11-02", decider)), SPEC).code, 1, decider)
  }
  const waitingDesign = design.replace("사용자 2026-11-02 (리뷰 뒤)", "사용자 2026-11-02 (확인 대기)")
  assert.equal(check(designRepo(VALID_REQ, waitingDesign), SPEC, "--design", DESIGN_PATH).code, 1)
  assert.equal(check(feature(annotated.replace("| 소유자만 |", "| 미정 |")), SPEC).code, 1)
})

test("확인 뒤 결정을 고치며 날짜를 둘 이상 적은 누가 칸과 확인 줄은 고칠 꼴을 알려 준다", () => {
  const decider = check(feature(VALID.replace("사용자 2026-11-02", "사용자 2026-11-29, 사용자가 뺌 2026-11-30")), SPEC)
  assert.equal(decider.code, 1)
  assert.ok(
    lines(decider).some((line) => line.includes("예: 사용자 2026-12-01") && line.includes("마지막 결정자 하나만 두고 이전 결정은 지운다")),
    decider.stdout,
  )
  // 날짜가 하나뿐인 틀린 꼴에는 예시만 붙인다
  const single = check(feature(VALID.replace("사용자 2026-11-02", "사용자 2026-11-02 확정")), SPEC)
  assert.ok(
    lines(single).some((line) => line.includes("예: 사용자 2026-12-01") && !line.includes("마지막 결정자")),
    single.stdout,
  )

  const confirmed = check(feature(VALID.replace("확인: 2026-11-02", "확인: 2026-11-30, 결정 고침 2026-12-01")), SPEC)
  assert.equal(confirmed.code, 1)
  const problem = lines(confirmed).filter((line) => line.includes("확인"))
  assert.ok(
    problem.some((line) => line.includes("예: 확인: 2026-12-01") && line.includes("마지막으로 확인받은 날짜 하나만")),
    confirmed.stdout,
  )
  assert.ok(!problem.some((line) => line.includes("확인 줄(제목 아래")), confirmed.stdout)
  // 고친 꼴은 통과한다
  assert.equal(check(feature(VALID.replace("확인: 2026-11-02", "확인: 2026-12-01")), SPEC).code, 0)
})

test("잘못 적힌 확인 줄 뒤에 올바른 확인 줄이 있으면 통과한다", () => {
  const repo = feature(VALID.replace("확인: 2026-11-02", "확인: 날짜 미정\n확인: 2026-11-02"))
  assert.equal(check(repo, SPEC).code, 0)
})

test("계획 커밋 문서로 끝난 요구사항은 문서 경로로 연결하고 다른 요구사항은 phase 에 배정한다", () => {
  const repo = feature()
  repo.file("docs/adr/choice.md", "# 결정\n기존 구조를 유지한다.\n")
  const data = plan({ requirements: ["R1", "R2"], plan_commit_requirements: { R2: "docs/adr/choice.md" } })
  assert.equal(checkPlan(repo, data).code, 0)
  for (const mapping of [null, ["R2"], { R3: "docs/adr/choice.md" }, { R2: "missing.md" }, { R2: "../outside.md" }, { R2: "" }]) {
    assert.equal(checkPlan(repo, { ...data, plan_commit_requirements: mapping }).code, 1, JSON.stringify(mapping))
  }
  repo.file("docs/adr/choice.md", "")
  assert.equal(checkPlan(repo, data).code, 1)
  assert.equal(checkPlan(feature(), plan({ requirements: ["R1", "R2"] })).code, 1)
})

test("결정이 없으면 이유가 한 줄 필요하다", () => {
  const head = VALID.split("## 결정\n")[0]
  assert.equal(check(feature(head + "## 결정\n없음: 기존 API 를 그대로 노출한다\n"), SPEC).code, 0)
  for (const body of ["없음\n", "없음:\n"]) assert.equal(check(feature(head + "## 결정\n" + body), SPEC).code, 1, body)
})

test("옛 미결정 절은 결정 표로 바꾸라고 알린다", () => {
  const head = VALID.split("## 결정\n")[0]
  const r = check(feature(head + "## 미결정\n없음\n"), SPEC)
  assert.equal(r.code, 1)
  assert.ok(
    lines(r).some((line) => line.includes("미결정")),
    r.stdout,
  )
})

test("확인 줄은 최종 검사만 막고 draft 는 막지 않는다", () => {
  const unconfirmed = check(feature(UNCONFIRMED), SPEC)
  assert.equal(unconfirmed.code, 1)
  assert.ok(
    lines(unconfirmed).some((line) => line.includes("확인")),
    unconfirmed.stdout,
  )
  assert.equal(check(feature(UNCONFIRMED), SPEC, "--draft").code, 0)
  assert.equal(check(feature(VALID.replace("2026-11-02\n## 목표", "2026-13-40\n## 목표")), SPEC).code, 1)
  // 본문 안의 확인 줄은 머리가 아니라서 세지 않는다
  assert.equal(check(feature(UNCONFIRMED.replace("## 설계\n", "## 설계\n확인: 2026-11-02\n")), SPEC).code, 1)
})

test("계획과 함께 주면 --draft 여도 확인한 스펙을 요구한다", () => {
  const repo = feature(UNCONFIRMED)
  assert.equal(checkPlan(repo, plan(), "--draft").code, 1)
  assert.equal(check(repo, SPEC, "--draft").code, 0)
})

test("저장소 밖 경로와 잘못된 계획은 실패한다", () => {
  const repo = feature()
  const cases = [plan({ spec: "../elsewhere.md" }), plan({ spec: join(repo.root, SPEC) }), plan({ requirements: "R1" }), plan({ phases: [null] })]
  for (const data of cases) assert.equal(checkPlan(repo, data).code, 1, JSON.stringify(data))
})

test("이어지지 않는 링크는 0 이 아닌 종료 코드를 낸다", () => {
  const repo = feature()
  repo.file("index.json", JSON.stringify(plan({ spec: "missing.md" })))
  assert.equal(check(repo, SPEC, "--plan", "index.json").code, 1)
})

test("스펙 경로가 저장소 밖이거나 없으면 읽지 못해 2 로 끝난다", () => {
  const repo = feature()
  assert.equal(check(repo, "docs/features/none/spec.md").code, 2)
  assert.equal(check(repo, "/etc/hosts").code, 2)
  assert.equal(check(repo, "../escape.md").code, 2)
})

test("옵션: 고유 접두, 위치 인자 없음과 알 수 없는 옵션", () => {
  const repo = feature(UNCONFIRMED)
  assert.equal(check(repo, SPEC, "--dra").code, 0)
  assert.equal(check(repo, SPEC, "--draft=1").code, 2)
  assert.equal(check(repo).code, 2)
  assert.equal(check(repo, SPEC, "--nope").code, 2)
  assert.equal(check(repo, SPEC, "--require-verification").code, 2)
  assert.equal(check(repo, "--help").code, 0)
})

// 기술 설계

function designRepo(spec = VALID_REQ, design = DESIGN): Repo {
  const repo = feature(spec)
  repo.file(DESIGN_PATH, design)
  return repo
}
const withDesign = (updates: Plan = {}): Plan => ({ spec: SPEC, design: DESIGN_PATH, requirements: ["REQ1"], phases: [{ requirements: ["REQ1"] }], ...updates })

test("새 스펙은 계획을 만들 때까지 기술 설계가 필요 없다", () => {
  const repo = designRepo()
  const noDesign = VALID_REQ.replace("## 설계\n실행 API 의 상태를 통합 테스트로 확인한다.\n", "")
  assert.equal(check(feature(noDesign), SPEC).code, 0)
  assert.equal(checkPlan(repo, withDesign()).code, 0)
  const data = withDesign()
  delete data.design
  const r = checkPlan(repo, data)
  assert.equal(r.code, 1)
  assert.ok(
    lines(r).some((line) => line.includes("design")),
    r.stdout,
  )
})

test("없는 설계와 저장소 밖 설계는 계획을 막는다", () => {
  const repo = designRepo()
  for (const design of ["missing.md", "../design.md", join(repo.root, DESIGN_PATH)]) {
    assert.equal(checkPlan(repo, withDesign({ design })).code, 1, design)
  }
})

test("연결하지 않은 요구사항, 모르는 ID, 빈 절, 열린 결정은 설계를 막는다", () => {
  const cases = [
    DESIGN.replace("| REQ2 | 조건부 상태 갱신을 사용한다 |", ""),
    DESIGN.replace("REQ2", "REQ9"),
    DESIGN.replace("작업 모듈이 상태를 소유한다.", ""),
    DESIGN.replace("없음: 기존 구조를 유지한다.", "| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n| DECISION1 | 저장소 | TBD | 작성자 | 관례 |"),
  ]
  for (const design of cases) assert.equal(check(designRepo(VALID_REQ, design), SPEC, "--design", DESIGN_PATH).code, 1, design)
  assert.equal(check(designRepo(), SPEC, "--design", DESIGN_PATH).code, 0)
})

test("스펙 안의 기술 설계는 중첩한 절을 쓴다", () => {
  const nested = DESIGN.split("\n")
    .slice(1)
    .map((line) => (line.startsWith("## ") ? "### " + line.slice(3) : line))
    .join("\n")
  const repo = feature(VALID_REQ + "\n## 기술 설계\n" + nested)
  assert.equal(checkPlan(repo, withDesign({ design: SPEC })).code, 0)
  assert.equal(check(repo, SPEC, "--design", SPEC).code, 0)
})

test("--design 검사는 사용자 확인 줄을 요구한다", () => {
  const ok = check(designRepo(), SPEC, "--design", DESIGN_PATH, "--draft")
  assert.equal(ok.code, 0, ok.stdout + ok.stderr)
  const failed = check(designRepo(VALID_REQ.replace("확인: 2026-11-02\n", "")), SPEC, "--design", DESIGN_PATH, "--draft")
  assert.equal(failed.code, 1, failed.stdout)
})

test("기존 R 형식 계획은 기술 설계 연결 없이 읽는다", () => {
  assert.equal(checkPlan(feature(VALID), plan()).code, 0)
})

// 인수 검증 계획

const VERIFICATION = SAMPLE.replaceAll("REQ1", "R1").replaceAll("REQ2", "R2")
const PLAN_DIR = "docs/features/cancel/tasks/cancel-api"
const withVerification = (updates: Plan = {}): Plan => ({
  spec: SPEC,
  requirements: ["R1", "R2"],
  verification_plan: "verification-plan.md",
  phases: [{ requirements: ["R1", "R2"] }],
  ...updates,
})

function verificationRepo(text = VERIFICATION): Repo {
  const repo = feature()
  repo.file(`${PLAN_DIR}/verification-plan.md`, text)
  return repo
}

function checkVerification(repo: Repo, data: Plan, required = false): Result {
  repo.file(`${PLAN_DIR}/index.json`, JSON.stringify(data))
  return check(repo, SPEC, "--plan", `${PLAN_DIR}/index.json`, ...(required ? ["--require-verification"] : []))
}

test("양식은 여러 사례를 받고 요구사항 누락을 막는다", () => {
  assert.equal(checkVerification(verificationRepo(), withVerification(), true).code, 0)
  const without = VERIFICATION.split("\n")
    .filter((line) => !line.startsWith("| R2 |"))
    .join("\n")
  const r = checkVerification(verificationRepo(without), withVerification())
  assert.equal(r.code, 1)
  assert.ok(
    lines(r).some((line) => line.includes("R2") && line.includes("없는 요구사항")),
    r.stdout,
  )
  const both = checkVerification(verificationRepo(VERIFICATION.replace("| R2 |", "| R1 |")), withVerification({ requirements: ["R1"], phases: [{ requirements: ["R1"] }] }))
  assert.equal(both.code, 0, both.stdout)
})

test("이번 PR 밖의 사례와 빈 절차는 통과하지 못한다", () => {
  const cases = [
    VERIFICATION.replace("| R2 |", "| R3 |"),
    VERIFICATION.replace("두 요청 성공, 취소 이력 1건", ""),
    VERIFICATION.replace("두 요청 성공, 취소 이력 1건", "{{actual expectation}}"),
    "```markdown\n" + VERIFICATION + "\n```",
  ]
  for (const text of cases) assert.equal(checkVerification(verificationRepo(text), withVerification()).code, 1, text)
})

test("worker 가 할 수 없는 실행 환경의 검증은 담당이 코디네이터여야 한다", () => {
  const orca = VERIFICATION.replace("격리된 API·DB 테스트 환경 | worker", "실제 Orca 로 worker 띄우기 | worker")
  const r = checkVerification(verificationRepo(orca), withVerification())
  assert.equal(r.code, 1)
  assert.ok(
    lines(r).some((line) => line.includes("R1") && line.includes("코디네이터")),
    r.stdout,
  )
  assert.equal(checkVerification(verificationRepo(orca.replace("띄우기 | worker", "띄우기 | 코디네이터")), withVerification()).code, 0)
  // 양식은 낱말 목록을 적는다. 목록의 낱말이 실제로 검사를 일으킨다
  const template = readFileSync(join(SKILL_DIR, "templates", "verification-plan.md"), "utf8")
  for (const word of ["Orca", "worker 띄우", "worker 를 띄", "worker 를 시작", "워커 띄", "코디네이터 세션"]) {
    assert.ok(template.includes(`\`${word}\``), word)
    const text = VERIFICATION.replace("격리된 API·DB 테스트 환경 | worker", `${word} 환경 | worker`)
    assert.equal(checkVerification(verificationRepo(text), withVerification()).code, 1, word)
  }
})

test("양식 주석이 선행 조건과 시점의 허용 값을 검사기의 값 그대로 적는다", () => {
  // 양식 주석을 읽은 작성자가 검사기만 아는 값을 짐작하지 않게 한다
  for (const value of [...PREREQUISITE_STARTS, ...VERIFICATION_TIMINGS]) assert.ok(SAMPLE.includes(`\`${value}\``), value)
  // 같은 값이 실제로 통과하고, 목록 밖의 값은 허용 값을 알려 주며 막힌다
  for (const prerequisite of PREREQUISITE_STARTS) {
    const timing = prerequisite === "없음" || prerequisite === "push" ? "PR 전" : "PR 뒤"
    const text = VERIFICATION.replace("| worker | 없음 | PR 전 |\n| R2", `| worker | ${prerequisite} | ${timing} |\n| R2`)
    assert.equal(checkVerification(verificationRepo(text), withVerification()).code, 0, prerequisite)
  }
  const wrong = checkVerification(verificationRepo(VERIFICATION.replace("| worker | 없음 | PR 전 |\n| R2", "| worker | 나중에 | 머지 뒤 |\n| R2")), withVerification())
  assert.equal(wrong.code, 1)
  assert.ok(
    lines(wrong).some((line) => line.includes(`시점은 ${VERIFICATION_TIMINGS.join(" 또는 ")}다`)),
    wrong.stdout,
  )
  assert.ok(
    lines(wrong).some((line) => line.includes(`선행 조건은 ${PREREQUISITE_STARTS.join(", ")} 중 하나로 시작한다`)),
    wrong.stdout,
  )
})

test("가짜 Orca 와 문서 예시는 실제 실행 환경이 아니며 같은 칸의 실제 Orca 는 막는다", () => {
  for (const environment of ["가짜 orca CLI 를 PATH 에 둔 로컬 테스트", "fake Orca CLI", "Orca 스텁", "mock orca"]) {
    const text = VERIFICATION.replaceAll("격리된 API·DB 테스트 환경", environment)
    assert.equal(checkVerification(verificationRepo(text), withVerification()).code, 0, environment)
  }
  const mixed = VERIFICATION.replace("격리된 API·DB 테스트 환경", "가짜 orca CLI 와 실제 Orca 환경")
  assert.equal(checkVerification(verificationRepo(mixed), withVerification()).code, 1)
  const prose = VERIFICATION + "\n실제 Orca 예시\n```markdown\n| R1 | 준비 | 실행 | 성공 | 실제 Orca | worker | 없음 | PR 전 |\n```\n"
  assert.equal(checkVerification(verificationRepo(prose), withVerification()).code, 0)
})

test("실행 담당은 worker 또는 코디네이터이고 담당 칸이 없는 옛 표도 받는다", () => {
  assert.equal(checkVerification(verificationRepo(VERIFICATION.replace("| worker |", "| 사람 |")), withVerification()).code, 1)
  const oldTable = VERIFICATION.replace("| 실행 담당 ", "").replace("| --- | --- | --- | --- | --- | --- | --- | --- |", "| --- | --- | --- | --- | --- | --- | --- |").replaceAll("| worker ", "")
  assert.equal(checkVerification(verificationRepo(oldTable), withVerification()).code, 0)
})

test("명령 안의 이스케이프한 파이프는 칸을 늘리지 않는다", () => {
  const text = VERIFICATION.replace("다른 사용자로 취소 API 를 호출하고 저장 상태를 조회", "`pytest tests/test_cancel.py \\| tee results.log`")
  const r = checkVerification(verificationRepo(text), withVerification())
  assert.equal(r.code, 0, r.stdout)
})

test("머지·배포가 필요한 검증은 PR 전이 될 수 없다", () => {
  for (const text of [VERIFICATION.replace("| 없음 | PR 전 |", "| 배포 | PR 전 |"), VERIFICATION.replace("| PR 전 |", "| 나중에 |")]) {
    assert.equal(checkVerification(verificationRepo(text), withVerification()).code, 1, text)
  }
  const after = VERIFICATION.replace("| 없음 | PR 전 |", "| 배포 후 | PR 뒤 |")
  assert.equal(checkVerification(verificationRepo(after), withVerification()).code, 0)
})

test("검증 계획 경로는 이 계획 폴더 기준이다", () => {
  const repo = verificationRepo()
  repo.file("docs/features/cancel/outside.md", VERIFICATION)
  for (const rel of ["../../outside.md", join(repo.root, "docs/features/cancel/outside.md"), "missing.md", ""]) {
    assert.equal(checkVerification(repo, withVerification({ verification_plan: rel })).code, 1, rel)
  }
  symlinkSync(join(repo.root, "docs/features/cancel/outside.md"), join(repo.root, PLAN_DIR, "linked.md"))
  assert.equal(checkVerification(repo, withVerification({ verification_plan: "linked.md" })).code, 1)
})

test("phase 안의 검증 계획과 필드 없는 옛 계획을 받는다", () => {
  const repo = verificationRepo()
  repo.file(`${PLAN_DIR}/phase-01.md`, "# phase\n## 목표\n취소\n" + VERIFICATION)
  assert.equal(checkVerification(repo, withVerification({ verification_plan: "phase-01.md" })).code, 0)
  const old = withVerification()
  delete old.verification_plan
  assert.equal(checkVerification(repo, old).code, 0)
  assert.equal(checkVerification(repo, old, true).code, 1)
})

const PR_ROWS_HEADER = "## PR 나눔\n\n| 번호 | 이름 | 맡는 요구사항 | 앞 PR |\n| --- | --- | --- | --- |\n"

function checkPrRows(rows: string, heading = PR_ROWS_HEADER): Result {
  const repo = feature(VALID_REQ)
  repo.file(DESIGN_PATH, DESIGN + "\n" + heading + rows)
  return check(repo, SPEC, "--design", DESIGN_PATH)
}

test("PR 나눔 절이 없는 기존 설계는 통과한다", () => {
  const result = checkPrRows("", "")
  assert.equal(result.code, 0, result.stdout)
})

test("스펙의 모든 요구사항을 한 PR에 맡기면 통과한다", () => {
  const result = checkPrRows("| 1 | 작업 취소 | REQ1, REQ2 | - |\n")
  assert.equal(result.code, 0, result.stdout)
})

test("한 요구사항을 여러 PR이 나누고 앞 PR을 쉼표로 이으면 통과한다", () => {
  const result = checkPrRows("| 1 | 권한 확인 | REQ1 | - |\n" + "| 2 | 취소 API | REQ1 | 1 |\n" + "| 3 | 이력 저장 | REQ2 | 1, 2 |\n\n의존 관계를 본문에서 설명한다.\n")
  assert.equal(result.code, 0, result.stdout)
})

for (const [scenario, row, message] of [
  ["번호가 건너뛰면", "| 3 | 이력 저장 | REQ2 | 1 |", /2번째 행 번호는 2/],
  ["스펙에 없는 요구사항이 들어가면", "| 2 | 이력 저장 | REQ2, REQ99 | 1 |", /스펙에 없는 요구사항.*REQ99/],
  ["스펙의 요구사항을 빠뜨리면", "| 2 | 권한 필터 | REQ1 | 1 |", /맡기지 않은 요구사항.*REQ2/],
  ["이름 양끝의 공백을 지웠을 때 이름이 같으면", "| 2 |  권한 확인  | REQ2 | 1 |", /이름이 중복/],
  ["자기 번호를 앞 PR로 적으면", "| 2 | 이력 저장 | REQ2 | 2 |", /자기보다 앞 번호/],
  ["나중 번호를 앞 PR로 적으면", "| 2 | 이력 저장 | REQ2 | 1, 3 |", /자기보다 앞 번호/],
  ["앞 PR 칸을 비우면", "| 2 | 이력 저장 | REQ2 |  |", /자기보다 앞 번호/],
  ["표의 칸을 빠뜨리면", "| 2 | 이력 저장 | REQ2 |", /4칸이어야 한다/],
  ["표 사이에 빈 줄을 넣으면", "\n| 2 | 이력 저장 | REQ2 | 1 |", /표 행은 빈 줄 없이/],
] as const) {
  test(`PR 나눔 표에서 ${scenario} 문서 검사가 실패한다`, () => {
    const result = checkPrRows(`| 1 | 권한 확인 | REQ1 | - |\n${row}\n`)
    assert.equal(result.code, 1)
    assert.match(result.stdout, message)
  })
}

test("PR 나눔 절의 표 머리글이 잘못되거나 본문 행이 없으면 실패한다", () => {
  const wrongHeader = checkPrRows("| 1 | 작업 취소 | REQ1, REQ2 | - |", PR_ROWS_HEADER.replace("앞 PR", "선행"))
  assert.equal(wrongHeader.code, 1)
  assert.match(wrongHeader.stdout, /순서의 표가 필요하다/)
  const noRows = checkPrRows("")
  assert.equal(noRows.code, 1)
  assert.match(noRows.stdout, /한 행 이상/)
})

test("스펙과 설계 양식은 실제 사용자 확인을 요구한다", () => {
  const specTemplate = join(ROOT, "skills/spec/templates/spec.md")
  const designTemplate = join(ROOT, "skills/technical-design/templates/design.md")
  if (!existsSync(specTemplate) || !existsSync(designTemplate)) return
  const repo = new Repo("plan-template-")
  repo.file("spec.md", readFileSync(specTemplate, "utf8"))
  repo.file("design.md", readFileSync(designTemplate, "utf8"))
  assert.equal(check(repo, "spec.md", "--draft").code, 0)
  assert.equal(check(repo, "spec.md").code, 1)
  assert.equal(check(repo, "spec.md", "--design", "design.md", "--draft").code, 1)
  // 확인 줄만 채운 스펙은 설계와 함께 통과한다
  const confirmed = readFileSync(specTemplate, "utf8").replace(/^(# .*\n)/, "$1확인: 2026-11-02\n")
  repo.file("spec.md", confirmed)
  const r = check(repo, "spec.md", "--design", "design.md")
  assert.equal(r.code, 0, r.stdout)
})

test("설계 양식 주석의 결정 표 예시를 검사기가 받는다", () => {
  const specTemplate = join(ROOT, "skills/spec/templates/spec.md")
  const designTemplate = join(ROOT, "skills/technical-design/templates/design.md")
  if (!existsSync(specTemplate) || !existsSync(designTemplate)) return
  const design = readFileSync(designTemplate, "utf8")
  const tables = [...design.matchAll(/(?:^<!-- \|.*\| -->\n)+/gm)].map(([block]) => block.replace(/^<!-- (\|.*\|) -->$/gm, "$1").trimEnd())
  const decision = tables.find((table) => table.startsWith("| ID |"))
  const adr = tables.find((table) => table.startsWith("| 결정 | 종류 |"))
  assert.ok(decision, "양식에 DECISION 표가 있다")
  assert.ok(adr, "양식에 ADR 결정 기록 표가 있다")
  const withDecision = (body: string) => design.replace(/## 결정\n[\s\S]*$/, `## 결정\n${body}\n`)
  const repo = new Repo("plan-template-decision-")
  repo.file("spec.md", readFileSync(specTemplate, "utf8").replace(/^(# .*\n)/, "$1확인: 2026-11-02\n"))
  const run = (body: string) => {
    repo.file("design.md", withDecision(body))
    return check(repo, "spec.md", "--design", "design.md")
  }
  let r = run(decision)
  assert.equal(r.code, 0, r.stdout)
  r = run(`${adr}\n\n${decision}`)
  assert.equal(r.code, 0, r.stdout)
  // ADR 결정 기록 표만 있으면 결정 표를 대신하지 않는다고 알린다
  r = run(adr)
  assert.equal(r.code, 1)
  assert.match(r.stdout, /ADR 결정 기록 표는 결정 표를 대신하지 않는다/)
})

test("경로는 심볼릭 링크를 먼저 따라간 뒤 `..` 를 처리한다", () => {
  const repo = new Repo("plan-symlink-")
  repo.file("docs/nested/.keep")
  repo.file("docs/spec.md", UNCONFIRMED)
  repo.file("spec.md", VALID)
  symlinkSync(join(repo.root, "docs/nested"), join(repo.root, "alias"))
  assert.equal(check(repo, "alias/../spec.md").code, 1)
  assert.equal(check(repo, "spec.md").code, 0)
})

test("확인 줄의 공백은 Python 의 공백 집합으로 본다", () => {
  const withGap = (gap: string) => VALID.replace("확인: 2026-11-02", `확인:${gap}2026-11-02`)
  assert.equal(check(feature(withGap("﻿")), SPEC).code, 1)
  assert.equal(check(feature(withGap("\u001F")), SPEC).code, 0)
  assert.equal(check(feature(withGap(" ")), SPEC).code, 0)
})

test("요구사항 칸의 쉼표로 나눈 ID 를 각각 검사한다", () => {
  for (const separator of [", ", "、", " , "]) {
    const text = VERIFICATION.replace("| R1 |", `| R1${separator}R2 |`).replace(/\n\| R2 \|[^\n]*/, "")
    const ok = checkVerification(verificationRepo(text), withVerification())
    assert.equal(ok.code, 0, ok.stdout)
    const bad = checkVerification(verificationRepo(text.replace(`R1${separator}R2`, `R1${separator}R3`)), withVerification())
    assert.ok(
      lines(bad).some((line) => line.includes("범위 밖의 요구사항: R3")),
      bad.stdout,
    )
    assert.ok(!lines(bad).some((line) => line.includes("범위 밖의 요구사항: R1")), bad.stdout)
  }
  for (const cell of ["R1,", "R1,,R2"]) {
    const text = VERIFICATION.replace("| R1 |", `| ${cell} |`)
    const result = checkVerification(verificationRepo(text), withVerification())
    assert.equal(result.code, 0, result.stdout)
  }
  const invalid = checkVerification(verificationRepo(VERIFICATION.replace("| R1 |", "| R1 R2 |")), withVerification())
  assert.ok(
    lines(invalid).some((line) => line.includes("한 칸에 ID 를 쉼표로 나눠 적는다")),
    invalid.stdout,
  )
})

test("선행 PR 은 prerequisite_for 가 있으면 requirements 가 비어도 통과하고 스펙과 설계 연결은 그대로 본다", () => {
  const repo = designRepo()
  const prerequisite = (updates: Plan = {}): Plan => ({ spec: SPEC, design: DESIGN_PATH, prerequisite_for: "런타임을 먼저 올려야 REQ1 을 구현할 수 있다", phases: [{}], ...updates })
  for (const data of [prerequisite(), prerequisite({ requirements: [], phases: [{ requirements: [] }] })]) {
    const r = checkPlan(repo, data, "--require-verification")
    assert.equal(r.code, 0, r.stdout)
  }
  // 표시가 없으면 빈 requirements 는 그대로 실패하고 선행 PR 표시를 안내한다
  const plain = prerequisite()
  delete plain.prerequisite_for
  const missing = checkPlan(repo, plain)
  assert.equal(missing.code, 1)
  assert.ok(
    lines(missing).some((line) => line.includes("prerequisite_for")),
    missing.stdout,
  )
  const broken: [Plan, string][] = [
    [prerequisite({ prerequisite_for: " " }), "이유를 적은 문장"],
    [prerequisite({ requirements: ["REQ1"] }), "requirements 가 빈 선행 PR 에만"],
    [prerequisite({ phases: [{ requirements: ["REQ1"] }] }), "phase 1: 선행 PR"],
    [prerequisite({ verification_plan: "verification-plan.md" }), "verification_plan"],
    [prerequisite({ spec: "../elsewhere.md" }), "스펙"],
  ]
  for (const [data, needle] of broken) {
    const r = checkPlan(repo, data)
    assert.equal(r.code, 1, JSON.stringify(data))
    assert.ok(r.stdout.includes(needle), `${needle}\n${r.stdout}`)
  }
  // 스펙 확인 줄 검사는 선행 PR 에도 그대로다
  const unconfirmed = designRepo(VALID_REQ.replace(/^확인: .*\n/m, ""))
  assert.equal(checkPlan(unconfirmed, prerequisite()).code, 1)
})

test("양식의 안내 주석만 남은 필수 절과 주석 안의 확인 줄은 채운 것으로 보지 않는다", () => {
  const goal = check(feature(VALID_REQ.replace("작업 취소", "<!-- 누구의 무엇을 바꾸는지 적는다 -->")), SPEC)
  assert.deepEqual([goal.code, lines(goal)[0]], [1, "스펙의 필수 절이 없거나 비었다: 목표"])

  const confirmed = check(feature(VALID_REQ.replace("확인: 2026-11-02", "<!--\n확인: 2026-11-02\n-->")), SPEC)
  assert.equal(confirmed.code, 1)
  assert.match(confirmed.stdout, /사용자 확인 줄.*이 없다/)

  const decisions = VALID_REQ.slice(VALID_REQ.indexOf("| ID | 결정 |"))
  const hidden = check(feature(VALID_REQ.replace(decisions, `<!--\n${decisions}-->\n`)), SPEC)
  assert.deepEqual([hidden.code, lines(hidden)[0]], [1, "스펙의 필수 절이 없거나 비었다: 결정"])

  // 안내 주석을 남긴 채 답을 적은 절과 인라인 코드의 `<!--` 는 그대로 받는다
  const kept = check(feature(VALID_REQ.replace(decisions, "<!-- 없으면 이유를 적는다 -->\n없음: 본문의 `<!--` 를 그대로 둔다.\n")), SPEC)
  assert.deepEqual([kept.code, kept.stdout], [0, PASSED])

  const repo = feature(VALID_REQ)
  repo.file(DESIGN_PATH, DESIGN.replace("작업 모듈이 상태를 소유한다.", "<!-- 모듈마다 맡는 일을 적는다 -->"))
  const design = check(repo, SPEC, "--design", DESIGN_PATH)
  assert.deepEqual([design.code, lines(design)[0]], [1, "기술 설계의 필수 절이 없거나 비었다: 책임과 경계"])
})
