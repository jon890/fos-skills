// 새로 쓰거나 고친 긴 문단과 표 칸만 막고, 옛 문장은 막지 않는지 본다. 규칙은 long-blocks.ts 머리 주석이 갖는다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { BLOCK_LIMITS } from "../../export-only-skills/korean-check/scripts/check-readability.ts"
import { type Doc, newLongBlocks, readDocs, readKnown, record } from "./long-blocks.ts"

const SENTENCE = "옛 문장이 길게 이어진다. " // 15자
const LONG = SENTENCE.repeat(30).trim()
const CELL = SENTENCE.repeat(12).trim()
const doc = (text: string, path = "docs/a.md"): Doc => ({ path, text })
const table = (...cells: string[]) => `| 이름 | 설명 |\n| --- | --- |\n| ${cells.join(" | ")} |\n`

describe("새로 쓰거나 고친 것만 막는다", () => {
  const known = record([doc(`# 제목\n\n${LONG}\n\n${table("값", CELL)}`)])

  test("목록에 없는 긴 문단과 표 칸은 줄 번호와 글자 수를 내고 막는다", () => {
    assert.deepEqual(newLongBlocks([doc(`# 제목\n\n${LONG}\n\n${table("값", CELL)}`)], {}), [
      `LONG docs/a.md:3 문단 ${LONG.length}자(기준 ${BLOCK_LIMITS.PARA}자)`,
      `LONG docs/a.md:7 2번째 칸 ${CELL.length}자(기준 ${BLOCK_LIMITS.CELL}자)`,
    ])
  })

  test("고치지 않은 옛 문장은 자리, 줄바꿈, 문서 이름이 달라져도 막지 않는다", () => {
    const moved = `새 문단이다.\n\n${LONG.replaceAll(". ", ".\n")}\n\n${table("다른 값", CELL)}`
    assert.deepEqual(newLongBlocks([doc(moved, "docs/b.md")], known), [])
  })

  test("링크 주소만 바꾼 옛 문장은 막지 않고, 글자를 고친 옛 문장은 막는다", () => {
    const linked = (url: string, word: string) => doc(`${LONG} [${word}](${url}) 를 본다.`)
    const old = record([linked("a.md", "문서")])
    assert.deepEqual(newLongBlocks([linked("../b.md", "문서")], old), [])
    assert.equal(newLongBlocks([linked("a.md", "안내")], old).length, 1)
  })

  test("같은 행의 다른 칸을 고쳐도 옛 긴 칸은 막지 않는다", () => {
    assert.deepEqual(newLongBlocks([doc(table("고친 값", CELL))], known), [])
  })

  test("줄여서 없어진 옛 문장이 목록에 남아 있어도 막지 않는다", () => assert.deepEqual(newLongBlocks([doc("짧다.")], known), []))
})

test("docs 와 README 만 보고 변경 기록과 에이전트 지침은 보지 않는다", () => {
  const paths = readDocs().map(({ path }) => path)
  for (const path of ["README.md", "docs/contributing.md", "skills/plan/README.md", "skills/browser/browser-driver/README.md"]) assert.ok(paths.includes(path), path)
  assert.deepEqual(
    paths.filter((path) => /(?:SKILL|CHANGELOG|AGENTS)\.md$|\/references\/|node_modules/.test(path)),
    [],
  )
})

test("저장소의 문서에 새로 쓰거나 고친 긴 문단과 표 칸이 없다", () => {
  assert.deepEqual(newLongBlocks(readDocs(), readKnown()), [], "두세 문장마다 빈 줄로 나누고 표 칸은 한두 문장으로 줄인다. 기준은 korean-check 의 references/korean-style.md 에 있다")
})
