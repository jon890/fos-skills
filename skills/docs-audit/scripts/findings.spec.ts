// findings 가 같은 파일을 두 이름으로 세거나 잘못 준 옵션을 조용히 넘기던 결함의 회귀 테스트. 내보내는 스킬이라 Node 내장 모듈과 이 스킬의 파일만 쓴다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { markRepo, run } from "../tests/inproc.ts"

const roots: string[] = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "findings-")))
  roots.push(root)
  markRepo(root)
  writeFileSync(join(root, "a.md"), "# 가\n\n본문\n")
  return root
}

const record = (root: string, input: string, ...args: string[]) => run("findings.ts", ["record", ...args], { cwd: root, input })
const FULL = ["--checker", "c", "--checker-version", "1", "--out", "f.jsonl"]

test("심볼릭 링크를 거친 절대 경로도 저장소 안의 상대 경로로 남긴다", () => {
  const root = repo()
  const link = `${root}-link`
  symlinkSync(root, link)
  roots.push(link)
  assert.equal(record(root, `${link}/a.md:3: 규칙\na.md:3: 규칙\n${link}/없음.md:1: 규칙\n`, ...FULL).code, 0)
  const rows = readFileSync(join(root, "f.jsonl"), "utf8").split("\n").filter(Boolean)
  assert.deepEqual(
    rows.map((row) => JSON.parse(row).file),
    ["a.md", "a.md", "없음.md"],
  )
})

test("저장소 밖 폴더를 가리키는 링크는 거친 이름으로, 안을 가리키는 링크는 실제 이름으로 남긴다", () => {
  const root = repo()
  const outside = `${root}-outside`
  mkdirSync(outside)
  roots.push(outside)
  writeFileSync(join(outside, "b.md"), "본문\n")
  symlinkSync(outside, join(root, "ext"))
  symlinkSync(root, join(root, "inner"))
  assert.equal(record(root, `ext/b.md:1: 규칙\n${root}/ext/b.md:1: 규칙\ninner/a.md:1: 규칙\n`, ...FULL).code, 0)
  const rows = readFileSync(join(root, "f.jsonl"), "utf8").split("\n").filter(Boolean)
  assert.deepEqual(
    rows.map((row) => JSON.parse(row).file),
    ["ext/b.md", "ext/b.md", "a.md"],
  )
})

test("값을 빠뜨린 옵션은 다음 옵션을 값으로 읽지 않고 사용법 오류로 끝낸다", () => {
  const root = repo()
  assert.equal(record(root, "a.md:3: 규칙\n", "--checker", "--checker-version", "1", "--out", "f.jsonl").code, 2)
  assert.equal(record(root, "a.md:3: 규칙\n", "--checker", "c", "--checker-version", "1", "--out", "--append").code, 2)
  assert.equal(existsSync(join(root, "f.jsonl")), false)
  assert.equal(existsSync(join(root, "--append")), false)
})

test("summary 는 값이 없거나 모르는 인자를 규칙별 집계로 넘기지 않는다", () => {
  const root = repo()
  record(root, "a.md:3: 규칙\n", ...FULL)
  const summary = (...args: string[]) => run("findings.ts", ["summary", ...args], { cwd: root }).code
  assert.equal(summary("f.jsonl", "--by", "file"), 0)
  assert.equal(summary("--by", "file", "f.jsonl"), 0)
  assert.equal(summary("f.jsonl", "--by"), 2)
  assert.equal(summary("f.jsonl", "--by=file"), 2)
  assert.equal(summary("f.jsonl", "g.jsonl"), 2)
})
