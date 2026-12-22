// test-speed 의 커버리지 집계 스크립트(scripts/v8-coverage.ts) 테스트.
// 실행 줄 세기, 범위 칠하기, 저장소 밖 복사본 맞추기, 기록 합치기, 표를 모두 메모리 값으로 본다. 프로세스를 띄우지 않는다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { collect, coveredLines, executableLines, isProduct, parseArgs, PathMatcher, render, results, stripTypes, type ScriptCoverage } from "../scripts/v8-coverage.ts"

const ROOT = "/repo"
const SRC = ["// 머리 주석", 'import type { A } from "./a"', "export function f(x) {", "  if (x) {", "    return 1", "  }", "  return 2", "}", "f(1)", ""].join("\n")
const at = (needle: string) => SRC.indexOf(needle)

// 모듈 전체를 1 회, f 를 1 회 돌았고 if 안은 돌았고 return 2 는 돌지 않은 기록
function record(url: string): ScriptCoverage {
  return {
    url,
    functions: [
      { ranges: [{ startOffset: 0, endOffset: SRC.length, count: 1 }] },
      {
        ranges: [
          { startOffset: at("export function"), endOffset: at("f(1)") - 1, count: 1 },
          { startOffset: at("  return 2"), endOffset: at("f(1)") - 2, count: 0 },
        ],
      },
    ],
  }
}

describe("인자", () => {
  test("폴더 하나와 옵션을 읽고, 폴더가 없거나 값이 틀리면 오류 문장을 낸다", () => {
    const opts = parseArgs(["/tmp/cov", "--depth", "3", "--shallow", "20", "--include", "^skills/"])
    assert.ok(typeof opts !== "string")
    assert.equal(opts.dir, "/tmp/cov")
    assert.equal(opts.depth, 3)
    assert.equal(opts.shallow, 20)
    assert.ok(opts.include?.test("skills/a.ts"))
    assert.match(parseArgs([]) as string, /coverage 폴더/)
    assert.match(parseArgs(["/a", "--depth", "0"]) as string, /--depth/)
    assert.match(parseArgs(["/a", "/b"]) as string, /하나만/)
  })
})

describe("제품 코드와 실행 줄", () => {
  test("테스트 파일, 테스트 폴더, 타입 선언, 스크립트가 아닌 파일은 제품 코드가 아니다", () => {
    assert.ok(isProduct("skills/a/scripts/x.ts"))
    assert.ok(isProduct("lib/y.mjs"))
    for (const rel of ["skills/a/x.spec.ts", "src/y.test.js", "skills/a/tests/h.ts", "fixtures/z.ts", "types/a.d.ts", "README.md"]) assert.equal(isProduct(rel), false, rel)
  })

  test("주석, 타입 import, 닫는 괄호만 있는 줄은 실행 줄에서 빠지고 줄의 첫 글자 위치를 낸다", () => {
    const lines = executableLines(SRC)
    assert.deepEqual(
      lines.map(([n]) => n),
      [2, 3, 4, 6, 8],
    )
    assert.equal(lines[1][1], at("if (x)"))
    assert.deepEqual(
      executableLines("/* 여러\n 줄 */\nx()\n").map(([n]) => n),
      [2],
    )
  })

  test("여러 줄 타입 선언은 TypeScript 파일에서 모든 줄이 실행 줄에서 빠지고, 남은 줄의 위치는 원문과 같다", () => {
    const text = ["type Section =", "  | 'a'", "  | 'b'", "interface P {", "  x: number", "}", "const y: number = 1", ""].join("\n")
    const lines = executableLines(stripTypes("a.ts", text))
    assert.deepEqual(
      lines.map(([n]) => n),
      [6],
    )
    assert.equal(lines[0][1], text.indexOf("const y"))
    assert.equal(stripTypes("a.js", text), text)
  })
})

describe("범위 칠하기", () => {
  test("줄의 첫 글자를 덮는 가장 좁은 범위의 횟수를 써서 돌지 않은 return 2 만 빠진다", () => {
    const covered = coveredLines(record("file:///repo/a.ts"), executableLines(SRC))
    assert.deepEqual([...covered].sort(), [2, 3, 4, 8])
  })
})

describe("저장소 밖 경로 맞추기", () => {
  const files = ["skills/k/scripts/check.ts", "skills/k/scripts/kit/args.ts", "a/kit/args2.ts", "b/kit/args2.ts"]
  const disk: Record<string, string> = { "/repo/skills/k/scripts/check.ts": "same", "/tmp/x/skills/k/scripts/check.ts": "same", "/tmp/y/skills/k/scripts/check.ts": "other" }
  const read = (abs: string) => disk[abs] ?? null

  test("저장소 안 경로는 그대로, 끝이 같은 복사본은 저장소 파일로 맞춘다", () => {
    const m = new PathMatcher(ROOT, files, read)
    assert.deepEqual(m.match("file:///repo/skills/k/scripts/check.ts"), { rel: "skills/k/scripts/check.ts", mapped: false })
    assert.deepEqual(m.match("file:///tmp/x/skills/k/scripts/check.ts"), { rel: "skills/k/scripts/check.ts", mapped: true })
  })

  test("쿼리나 조각을 붙여 다시 불러온 모듈은 그것을 뺀 파일 경로로 맞춘다", () => {
    const m = new PathMatcher(ROOT, files, read)
    assert.deepEqual(m.match("file:///repo/skills/k/scripts/check.ts?call=3"), { rel: "skills/k/scripts/check.ts", mapped: false })
    assert.deepEqual(m.match("file:///tmp/x/skills/k/scripts/check.ts#x"), { rel: "skills/k/scripts/check.ts", mapped: true })
  })

  test("마지막 두 마디가 하나뿐이면 맞추고, 여럿이거나 복사본 내용이 다르거나 node_modules 면 맞추지 않는다", () => {
    const m = new PathMatcher(ROOT, files, read)
    assert.deepEqual(m.match("file:///tmp/z/copy/kit/args.ts"), { rel: "skills/k/scripts/kit/args.ts", mapped: true })
    assert.equal(m.match("file:///tmp/z/kit/args2.ts").rel, null)
    assert.equal(m.match("file:///tmp/y/skills/k/scripts/check.ts").rel, null)
    assert.equal(m.match("file:///tmp/node_modules/skills/k/scripts/check.ts").rel, null)
    assert.equal(m.match("node:fs").rel, null)
  })
})

describe("기록 합치기와 표", () => {
  test("프로세스마다 남은 기록의 덮인 줄을 합치고, 한 번도 불러오지 않은 파일은 불러옴 아니오로 낸다", () => {
    const files = ["skills/a/scripts/a.ts", "skills/b/scripts/b.ts"]
    const source = (rel: string) => (files.includes(rel) ? SRC : null)
    const second: ScriptCoverage = { url: "file:///tmp/copy/skills/a/scripts/a.ts", functions: [{ ranges: [{ startOffset: 0, endOffset: SRC.length, count: 1 }] }] }
    const raw = [JSON.stringify({ result: [record("file:///repo/skills/a/scripts/a.ts")] }), JSON.stringify({ result: [second] }), "깨진 JSON"]
    const collected = collect(raw, new PathMatcher(ROOT, files, () => null), new Set(files), source)
    assert.equal(collected.records, 2)
    assert.equal(collected.mapped, 1)
    const out = results(files, collected, source)
    assert.deepEqual(out.get("skills/a/scripts/a.ts"), { exec: 5, covered: 5, loaded: true })
    assert.deepEqual(out.get("skills/b/scripts/b.ts"), { exec: 5, covered: 0, loaded: false })

    const table = render(out, 2, 50)
    assert.match(table, /\| skills\/a \| 1 \| 1 \| 5 \| 5 \| 100\.0% \|/)
    assert.match(table, /\| 전체 \| 2 \| 1 \| 10 \| 5 \| 50\.0% \|/)
    assert.match(table, /얕은 파일\(50% 미만\) 1개/)
    assert.match(table, /\| skills\/b\/scripts\/b\.ts \| 5 \| 0 \| 0\.0% \| 아니오 \|/)
  })
})
