import assert from "node:assert/strict"
import { test } from "node:test"
import { comparePreview } from "../preview/compare.ts"
import { comparisonText, reportRows, summary } from "./report.ts"

test("보고서는 제목과 목록, 강조, 링크를 구분하고 공백과 빈 줄을 보존한다", () => {
  const source = "## 결정\n\n  - 확인  항목\n**주의**\n[문서](https://example.org)\n"
  const rows = reportRows(source)
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["heading", "text", "list", "bold", "link", "text"],
  )
  assert.equal(rows[2].depth, 1)
  assert.equal(rows.map((row) => row.text).join("\n"), source)
})

test("좁은 표는 행마다 열 제목을 붙이고 빈 칸, 이스케이프한 구분자와 표 뒤 본문을 남긴다", () => {
  const rows = reportRows("| 항목 | 내용 |\n| --- | :---: |\n|가|  하나  둘|\n|나\\|다||\n다음")
  assert.deepEqual(
    rows.map((row) => row.text),
    ["항목 · 가", "내용 ·   하나  둘", "", "항목 · 나\\|다", "내용 · ", "다음"],
  )
  const malformed = "가|나\n---|---\n1|2|3"
  assert.equal(
    reportRows(malformed)
      .map((row) => row.text)
      .join("\n"),
    malformed,
  )
})

test("코드의 표와 짧은 닫기 기호를 본문으로 해석하지 않고 HTML과 실행 주소도 글자로만 남긴다", () => {
  const code = "~~~~md\n~~~\n가|나\n---|---\n1|2\n\t# 제목\n~~~~"
  const source = code + "\n<img src='https://example.org'>\n[예](javascript:alert(1))"
  const rows = reportRows(source)
  assert.ok(rows.slice(0, -2).every((row) => row.kind === "code"))
  assert.ok(rows.slice(-2).every((row) => row.kind === "text"))
  assert.equal(rows.map((row) => row.text).join("\n"), source)
  assert.equal(reportRows("\u001b[2J")[0].text, "\\u001b[2J")
})

test("카드에는 판단과 권장안, 주의점, 행동만 남기고 예시와 긴 전문을 뺀다", () => {
  const source = "제목\n~~~\n권장안: 예시\n~~~\n- **권장안**: 유지\n결정: 시점\n주의점: 지연\n조치: 확인\n" + "전문".repeat(1000)
  assert.equal(summary("3. 대상 선택"), "3. 대상 선택")
  assert.equal(summary(source), "결정: 시점\n권장안: 유지\n주의점: 지연\n조치: 확인")
  assert.equal(summary("첫 문장입니다. 다음 문장입니다."), "첫 문장입니다.")
  assert.ok(summary("결정: " + "글".repeat(1000)).endsWith("…"))
  assert.equal(summary("~~~\n결정: 무시\n~~~"), "")
})

test("기존 비교 결과의 새 글과 변경 전후, 배경을 보존하고 확인 실패 시 사유만 보인다", () => {
  const body = "  내용  \n\n"
  assert.equal(comparisonText(comparePreview(body, () => undefined)), "## 새 글\n" + body)
  assert.equal(comparisonText(comparePreview(body, () => "직전")), "## 변경 전\n직전\n\n## 변경 후\n" + body)
  assert.equal(comparisonText({ canApprove: true, kind: "explicit", before: "전", after: "후", context: "배경" }), "배경\n\n## 변경 전\n전\n\n## 변경 후\n후")
  assert.equal(comparisonText({ canApprove: false, reason: "원문 없음" }), "원문 없음")
})
