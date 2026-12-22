// check_feature.ts 가 표준 출력 끝에 붙이는 결과 요약 줄을 본다. 프로세스를 띄우지 않고 run 과 출력 함수를 직접 부른다
import assert from "node:assert/strict"
import { test } from "node:test"
import { mainStdout, run, summaryLine } from "../scripts/check_feature.ts"
import { tempDir, VALID, write } from "./test-data.ts"

test("검사를 통과하면 출력이 비지 않고 마지막 줄이 통과 요약이라, tail 로 받아도 통과인지 알 수 있다", () => {
  const root = tempDir("check-feature-summary-")
  write(`${root}/spec.md`, VALID)
  const result = run(["spec.md"], root)
  assert.equal(result.code, 0, result.stdout)
  assert.equal(mainStdout(result), "check_feature: 통과(종료 코드 0)\n")
})

test("위반이 있으면 위반 줄 뒤 마지막 줄에 위반 건수와 종료 코드 1 을 낸다", () => {
  const root = tempDir("check-feature-summary-")
  write(`${root}/spec.md`, "# 빈 스펙\n")
  const result = run(["spec.md", "--draft"], root)
  assert.equal(result.code, 1)
  const lines = mainStdout(result).trimEnd().split("\n")
  assert.equal(lines.at(-1), `check_feature: 위반 ${lines.length - 1}건(종료 코드 1)`)
  assert.ok(lines.length > 1, "위반 줄이 요약 줄 앞에 있어야 한다")
})

test("계획 폴더에 index.json 이 없으면 읽기 오류 요약과 종료 코드 2 를 표준 출력에 낸다(PR #1160 재현)", () => {
  const root = tempDir("check-feature-summary-")
  write(`${root}/spec.md`, VALID)
  write(`${root}/docs/features/x/spec.md`, VALID)
  const result = run(["spec.md", "--plan", "docs/features"], root)
  assert.equal(result.code, 2, result.stderr)
  assert.equal(mainStdout(result), "check_feature: 읽기 또는 인자 오류(종료 코드 2)\n")
})

test("인자 오류도 읽기 오류와 같은 요약 줄을 내고, --help 에는 요약 줄을 붙이지 않는다", () => {
  assert.equal(summaryLine(run(["--unknown"], tempDir("check-feature-summary-"))), "check_feature: 읽기 또는 인자 오류(종료 코드 2)")
  const help = run(["--help"], tempDir("check-feature-summary-"))
  assert.equal(mainStdout(help), help.stdout)
  assert.doesNotMatch(mainStdout(help), /check_feature: 통과/)
})
