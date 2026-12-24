// 워크트리가 사라진 기록 찾기에서 보관 기간 안의 폴더를 읽지 않고 넘기는지 본다. 기록은 임시 폴더에 둔다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { findOrphanSessions } from "../scripts/lib/session_survey.ts"

const OLD = 1_700_000_000
const CUTOFF = OLD + 86_400
let base = ""

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "session-survey-"))
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

function record(file: string, seconds: number): void {
  const path = join(base, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ cwd: join(base, "gone") })}\n`)
  utimesSync(path, seconds, seconds)
}

const names = (before?: number, unknown: string[] = []) => findOrphanSessions(base, (path) => unknown.push(path), before).map((item) => item.path)

test("기준 시각 뒤에 바뀐 파일이 있는 폴더는 기록을 읽지 않고 넘긴다", () => {
  record("recent/a.jsonl", CUTOFF)
  // 가리키는 파일이 없는 링크라 기록을 열면 읽지 못한 것으로 알린다
  symlinkSync(join(base, "missing"), join(base, "recent", "b.jsonl"))
  const all: string[] = []
  assert.deepEqual(names(undefined, all), [])
  assert.deepEqual(all, [join(base, "recent", "b.jsonl")])
  const skipped: string[] = []
  assert.deepEqual(names(CUTOFF, skipped), [])
  assert.deepEqual(skipped, [])
})

test("폴더의 수정 시각이 오래됐어도 안쪽 기록이 최근이면 넘긴다", () => {
  record("nested/a.jsonl", OLD)
  record("nested/deep/subagents/b.jsonl", CUTOFF)
  for (const dir of ["nested/deep/subagents", "nested/deep", "nested"]) utimesSync(join(base, dir), OLD, OLD)
  assert.deepEqual(names(CUTOFF), [])
  assert.deepEqual(names(CUTOFF + 1), [join(base, "nested")])
})

test("모든 파일이 기준 시각보다 오래된 폴더는 폴더의 수정 시각이 최근이어도 찾고, 기준이 없으면 모두 찾는다", () => {
  record("old/a.jsonl", OLD)
  record("recent/a.jsonl", CUTOFF)
  assert.deepEqual(names(CUTOFF), [join(base, "old")])
  assert.deepEqual(names().sort(), [join(base, "old"), join(base, "recent")])
})
