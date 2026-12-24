// 공부 후보 폴더 읽기(lib/records/study.ts 의 scan)를 본다. 명령의 동작은 study/study-candidates.spec.ts 가 본다.

import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { scan } from "./study.ts"

test("읽지 못하는 후보 파일이 있어도 나머지 후보를 읽고 그 파일을 알린다", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "study-scan-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  chmodSync(dir, 0o755)
  const text = "---\n주제: 가\n상태: 후보\n---\n"
  for (const name of ["a.md", "b.md"]) writeFileSync(join(dir, name), text)
  chmodSync(join(dir, "b.md"), 0)
  // root 는 권한과 상관없이 읽으므로 읽는 동안만 다른 사용자로 본다
  const root = process.geteuid?.() === 0
  if (root) process.seteuid!(65534)
  try {
    const found = scan(dir)
    assert.deepEqual(
      found.candidates.map((c) => c.slug),
      ["a"],
    )
    assert.deepEqual(found.broken, [join(dir, "b.md")])
  } finally {
    if (root) process.seteuid!(0)
  }
})
