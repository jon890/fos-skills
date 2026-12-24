// lib/spec/spec-reserve.ts 가 줄 형식 지시서의 번호 예약 요청을 읽고 결과 블록을 쓰는 규칙을 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { BLOCK_START, reserveRequestsOf, withReservedBlock, type Reserved } from "./spec-reserve.ts"

const REQUEST = { kind: "adr", module: "docs", name: "add thing" } as const
const RESERVED: Reserved = { ...REQUEST, label: "053", path: "docs/adr/053-add-thing.md" }
const EXAMPLE = "```md\n번호 예약: sql app example\n번호 예약: <종류> <모듈> <이름>\n```\n"

test("줄 끝이 CRLF 인 지시서의 요청도 읽는다", () => {
  assert.deepEqual(reserveRequestsOf("# 일\r\n번호 예약: adr docs add thing\r\n끝\r\n"), { requests: [REQUEST], problems: [] })
})

test("코드 블록에 든 요청 예시는 예약하지 않고 결과 블록도 그 안에 쓰지 않는다", () => {
  const text = `번호 예약: adr docs add thing\n${EXAMPLE}`
  assert.deepEqual(reserveRequestsOf(text), { requests: [REQUEST], problems: [] })
  const written = withReservedBlock(text, [RESERVED])
  assert.equal(written.split("\n")[1], BLOCK_START)
  assert.ok(written.endsWith(EXAMPLE))
})

test("요청 줄이 줄바꿈 없이 끝나는 CRLF 지시서에도 요청 줄과 블록 사이에 같은 줄 끝을 넣는다", () => {
  const written = withReservedBlock("# 일\r\n번호 예약: adr docs add thing", [RESERVED])
  assert.ok(written.startsWith(`# 일\r\n번호 예약: adr docs add thing\r\n${BLOCK_START}\r\n`))
  assert.doesNotMatch(written, /[^\r]\n/)
})

test("CRLF 지시서에 결과 블록을 다시 써도 줄 끝과 내용이 늘거나 섞이지 않는다", () => {
  for (const text of ["번호 예약: adr docs add thing\r\n끝\r\n", "# 일\r\n번호 예약: adr docs add thing\r\n"]) {
    const once = withReservedBlock(text, [RESERVED])
    assert.ok(once.includes(BLOCK_START))
    assert.doesNotMatch(once, /[^\r]\n/)
    assert.equal(withReservedBlock(once, [RESERVED]), once)
    assert.deepEqual(reserveRequestsOf(once).requests, [REQUEST])
  }
})
