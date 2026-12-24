// plan_copy 가 원본을 바꾸지 않고, 실패한 뒤 다시 돌릴 수 있는지 본다.

import assert from "node:assert/strict"
import fs, { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test } from "node:test"
import { PLAN_COPY, run, tempDir, write } from "../tests/fixtures.ts"
import { copyPlan } from "./plan_copy.ts"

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

test("계획 폴더 안을 가리키는 상대 링크는 옮긴 뒤에도 새 폴더의 파일을 가리킨다", () => {
  const root = tempDir("plan-copy-")
  const source = join(root, "인계 계획/a")
  write(join(source, "index.json"), JSON.stringify({ name: "a" }))
  write(join(source, "phase-01.md"), "본문")
  write(join(source, "그림/x.txt"), "x")
  write(join(root, "인계 계획/밖.md"), "밖")
  symlinkSync("phase-01.md", join(source, "첫 단계.md"))
  symlinkSync("../phase-01.md", join(source, "그림/위.md"))
  symlinkSync("../밖.md", join(source, "밖.md"))
  const dest = join(root, "tasks/b")
  const done = run(PLAN_COPY, { args: ["--move", source, dest] })
  assert.equal(done.code, 0, done.stderr)
  assert.equal(readlinkSync(join(dest, "첫 단계.md")), "phase-01.md")
  assert.equal(readFileSync(join(dest, "첫 단계.md"), "utf8"), "본문")
  assert.equal(readFileSync(join(dest, "그림/위.md"), "utf8"), "본문")
  // 폴더 밖을 가리키는 링크는 새 자리에서도 같은 파일을 가리켜야 한다
  assert.equal(readFileSync(join(dest, "밖.md"), "utf8"), "밖")
})

// 링크를 지우고 다시 만들면 글자는 같아도 바뀐 시각이 달라진다
const stamp = (path: string) => [readlinkSync(path), lstatSync(path).ctimeMs]

test("계획 폴더나 상위 폴더를 가리키는 링크가 있어도 원본을 바꾸지 않고, 옮긴 뒤에는 새 폴더를 가리킨다", () => {
  for (const [link, target] of [
    ["self", "."],
    ["sub/up", ".."],
    ["again", "../a/sub"],
  ]) {
    const root = tempDir("plan-copy-")
    const source = join(root, "a")
    write(join(source, "index.json"), JSON.stringify({ name: "a" }))
    write(join(source, "sub/x.md"), "x")
    symlinkSync("index.json", join(source, "첫.json"))
    symlinkSync(target, join(source, link))
    const before = [stamp(join(source, "첫.json")), stamp(join(source, link))]
    const copied = run(PLAN_COPY, { args: [source, join(root, "b")] })
    assert.equal(copied.code, 0, `${link}: ${copied.stderr}`)
    assert.deepEqual([stamp(join(source, "첫.json")), stamp(join(source, link))], before, link)
    assert.equal(run(PLAN_COPY, { args: ["--move", source, join(root, "c")] }).code, 0)
    assert.equal(realpathSync(join(root, "c", link)), join(root, "c", link === "again" ? "sub" : ""), link)
  }
})

test("폴더 밖을 가리키는 폴더 링크를 따라가 밖의 파일을 바꾸지 않는다", () => {
  const root = tempDir("plan-copy-")
  const source = join(root, "plans/a")
  write(join(source, "index.json"), JSON.stringify({ name: "a" }))
  write(join(root, "ext/real.md"), "밖")
  symlinkSync("real.md", join(root, "ext/link.md"))
  symlinkSync("../../ext", join(source, "ext"))
  const before = stamp(join(root, "ext/link.md"))
  const done = run(PLAN_COPY, { args: [source, join(root, "b")] })
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(stamp(join(root, "ext/link.md")), before)
  assert.equal(readFileSync(join(root, "b/ext/link.md"), "utf8"), "밖")
})

test("index.json 이 링크여도 name 을 맞추며 링크가 가리키는 파일을 바꾸지 않는다", () => {
  const root = tempDir("plan-copy-")
  const shared = write(join(root, "shared.json"), JSON.stringify({ name: "a" }))
  mkdirSync(join(root, "a"))
  symlinkSync("../shared.json", join(root, "a/index.json"))
  assert.equal(run(PLAN_COPY, { args: [join(root, "a"), join(root, "b")] }).code, 0)
  assert.equal(JSON.parse(readFileSync(shared, "utf8")).name, "a")
  assert.equal(JSON.parse(readFileSync(join(root, "b/index.json"), "utf8")).name, "b")
})

test("복사하다 실패하면 만들다 만 새 폴더를 치워 다시 돌릴 수 있고 원본은 남는다", () => {
  const root = tempDir("plan-copy-")
  const source = join(root, "a")
  write(join(source, "index.json"), JSON.stringify({ name: "a" }))
  // 원본은 경로 길이 한도 안이고, 이름이 긴 새 폴더에서는 한도를 넘어 중간에 실패한다
  let deep = source
  try {
    for (;;) {
      const next = join(deep, "d".repeat(100))
      mkdirSync(next)
      deep = next
    }
  } catch {
    // 한도에 닿았다
  }
  const dest = join(root, "b".repeat(200))
  assert.throws(() => copyPlan(source, dest, true), { code: "ENAMETOOLONG" })
  assert.equal(existsSync(dest), false)
  assert.equal(existsSync(deep), true)
  assert.equal(run(PLAN_COPY, { args: [source, join(root, "b")] }).code, 0)
})

test("복사 도중 강제로 꺼져도 새 이름의 폴더는 없어 다시 돌리면 된다", (t) => {
  const root = tempDir("plan-copy-")
  const source = join(root, "a")
  write(join(source, "index.json"), JSON.stringify({ name: "a" }))
  write(join(source, "phase-01.md"), "본문")
  const dest = join(root, "tasks/b")
  // 강제로 꺼지면 뒤처리도 돌지 않는다. 두 번째 파일에서 멈추고 지우기를 막아 그 상태를 만든다
  const copyFile = fs.copyFileSync
  let copied = 0
  t.mock.method(fs, "copyFileSync", ((from: string, to: string) => {
    if (copied++) throw new Error("꺼짐")
    copyFile(from, to)
  }) as never)
  t.mock.method(fs, "rmSync", (() => undefined) as never)
  syncBuiltinESMExports()
  try {
    assert.throws(() => copyPlan(source, dest), /꺼짐/)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal(copied, 2)
  assert.equal(existsSync(dest), false)
  const done = run(PLAN_COPY, { args: [source, dest] })
  assert.equal(done.code, 0, done.stderr)
  assert.equal(JSON.parse(readFileSync(join(dest, "index.json"), "utf8")).name, "b")
  assert.equal(readFileSync(join(dest, "phase-01.md"), "utf8"), "본문")
})

test("다 만든 새 폴더는 권한이 보통 폴더와 같고 임시 폴더를 남기지 않는다", () => {
  const root = tempDir("plan-copy-")
  write(join(root, "a/index.json"), JSON.stringify({ name: "a" }))
  mkdirSync(join(root, "보통"))
  assert.equal(run(PLAN_COPY, { args: [join(root, "a"), join(root, "b")] }).code, 0)
  assert.deepEqual(readdirSync(root).sort(), ["a", "b", "보통"])
  assert.equal(lstatSync(join(root, "b")).mode, lstatSync(join(root, "보통")).mode)
})
