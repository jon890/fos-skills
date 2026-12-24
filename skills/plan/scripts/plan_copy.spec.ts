// plan_copy 가 원본을 바꾸지 않고, 실패한 뒤 다시 돌릴 수 있는지 본다.

import assert from "node:assert/strict"
import { existsSync, lstatSync, readdirSync, readFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { PLAN_COPY, run, tempDir, write } from "../tests/fixtures.ts"

test("원본이 심볼릭 링크여도 내용을 복사하고 원본의 name 을 바꾸지 않는다", () => {
  const root = tempDir("plan-copy-")
  const real = join(root, "real")
  write(join(real, "index.json"), JSON.stringify({ name: "real" }))
  symlinkSync(real, join(root, "link"))
  const dest = join(root, "copied")
  const done = run(PLAN_COPY, { args: [join(root, "link"), dest] })
  assert.equal(done.code, 0, done.stderr)
  assert.equal(JSON.parse(readFileSync(join(real, "index.json"), "utf8")).name, "real")
  assert.equal(lstatSync(dest).isSymbolicLink(), false)
  assert.equal(JSON.parse(readFileSync(join(dest, "index.json"), "utf8")).name, "copied")
})

test("원본 index.json 을 읽지 못하면 새 폴더를 만들지 않아 고친 뒤 다시 돌릴 수 있다", () => {
  const root = tempDir("plan-copy-")
  const source = join(root, "a")
  const dest = join(root, "b")
  for (const broken of ["{", "[]"]) {
    write(join(source, "index.json"), broken)
    assert.equal(run(PLAN_COPY, { args: [source, dest] }).code, 1)
    assert.equal(existsSync(dest), false, broken)
  }
  write(join(source, "index.json"), JSON.stringify({ name: "a" }))
  assert.equal(run(PLAN_COPY, { args: [source, dest] }).code, 0)
})

test("새 폴더가 원본 안이면 만들지 않고 끝난다", () => {
  const root = tempDir("plan-copy-")
  write(join(root, "real/index.json"), JSON.stringify({ name: "real" }))
  symlinkSync(join(root, "real"), join(root, "link"))
  for (const [source, dest] of [
    ["real", "real/x"],
    ["real", "link/x/y"],
    ["link", "real/x"],
  ]) {
    const done = run(PLAN_COPY, { cwd: root, args: [source, dest] })
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.stderr, /원본 안에 둘 수 없다/)
    assert.deepEqual(readdirSync(join(root, "real")), ["index.json"])
  }
  // 이름이 앞부분만 같은 옆 폴더는 원본 안이 아니다
  assert.equal(run(PLAN_COPY, { cwd: root, args: ["real", "real2"] }).code, 0)
})
