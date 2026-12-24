// lib/fs.ts 의 실경로가 폴더의 실제 이름을 주는지 본다.
// 대소문자를 가리지 않는 디스크(macOS 기본)는 realpathSync.native 를 바꿔 끼워 어디서나 흉내 내고, 실제 디스크 확인은 그런 환경에서만 돈다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { real, realPath } from "./fs.ts"

let tmp: string
let ignoresCase = false

before(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "lib-fs-")))
  mkdirSync(join(tmp, "Work", "Tree"), { recursive: true })
  ignoresCase = existsSync(join(tmp, "work"))
})

after(() => rmSync(tmp, { recursive: true, force: true }))

describe("실경로", () => {
  test("링크를 풀고 실제 이름을 낸다", () => {
    symlinkSync(join(tmp, "Work"), join(tmp, "link"))
    for (const resolved of [real, realPath]) assert.equal(resolved(join(tmp, "link", "Tree")), join(tmp, "Work", "Tree"))
  })

  test("없는 경로는 real 이 절대경로로, realPath 가 있는 앞부분을 풀어 낸다", () => {
    assert.equal(real(join(tmp, "Work", "..", "none")), join(tmp, "none"))
    symlinkSync(join(tmp, "Work"), join(tmp, "link-2"))
    assert.equal(realPath(join(tmp, "link-2", "none", "deep")), join(tmp, "Work", "none", "deep"))
  })

  test("OS 가 알려 준 실제 이름을 쓴다", (t) => {
    t.mock.method(realpathSync, "native", (path: string) => {
      if (path.endsWith("none")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      return path.replace("/work", "/Work").replace("/tree", "/Tree")
    })
    for (const resolved of [real, realPath]) assert.equal(resolved(join(tmp, "work", "tree")), join(tmp, "Work", "Tree"))
    assert.equal(realPath(join(tmp, "work", "none")), join(tmp, "Work", "none"))
  })

  test("대소문자가 다른 경로를 실제 이름으로 바꾼다", (t) => {
    if (!ignoresCase) return t.skip("대소문자를 가리는 디스크다")
    for (const resolved of [real, realPath]) assert.equal(resolved(join(tmp, "work", "TREE")), join(tmp, "Work", "Tree"))
  })
})
