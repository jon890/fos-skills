import assert from "node:assert/strict"
import { syncBuiltinESMExports } from "node:module"
import fs, { linkSync, renameSync, lstatSync, readdirSync, readFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { surveyData } from "../scripts/survey_data.ts"
import { Sandbox, write, withUnreadable } from "./helpers.ts"

const stat = (path: string) => lstatSync(path, { bigint: true })
test("숨김 파일과 폴더를 따로 정렬하고 같은 크기는 경로순으로 상위만 표시한다", () => {
  const box = new Sandbox()
  const root = box.home
  const list = write(join(box.root, "approved"), "[]")
  for (let i = 10; i < 35; i++) write(join(root, "." + i, "data"), "x")
  const big = write(join(root, ".34", "large"), "x".repeat(65536))
  const before = readdirSync(root, { recursive: true }).sort()
  const lines: string[] = []
  const { files, directories } = surveyData(root, (l) => lines.push(l), {
    stat: (p, name) => Object.assign(stat(name), { blocks: p === big ? 128n : 8n }),
    names: (_, name) => readdirSync(name).reverse(),
  })
  for (const rows of [files, directories]) {
    assert.equal(rows.length, 20)
    assert.ok(rows[0].path.includes(".34"))
    assert.ok(rows[1].path.includes(".10"))
    assert.ok(rows.every((r) => r.path !== root))
  }
  assert.equal(files[0].bytes, 65536)
  assert.equal(directories[0].bytes, 73728)
  assert.match(lines.join("\n"), /APFS.*공유 공간/)
  assert.equal(lines.filter((l) => l.includes("20개 중 20개 표시")).length, 2)
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before)
  assert.equal(readFileSync(list, "utf8"), "[]")
  assert.equal(box.run("survey_data", ["--apply"]).code, 2)
})

test("링크와 다른 장치에는 진입하지 않고 읽지 못한 폴더의 조상만 순위에서 뺀다", () => {
  const root = new Sandbox().home
  const keep = write(join(root, "good", "data"), "ok")
  const mount = join(root, "mount")
  const link = join(root, "link")
  const denied = join(root, "bad", "hidden")
  write(join(mount, "other"), "no")
  write(join(denied, "file"), "no")
  symlinkSync(mount, link)
  const visited: string[] = []
  const lines: string[] = []
  const { files, directories } = surveyData(root, (l) => lines.push(l), {
    stat: (p, name) => (p === mount ? Object.assign(stat(name), { dev: -1n }) : stat(name)),
    names: (p, name) => {
      visited.push(p)
      if (p === denied) throw Object.assign(new Error("EACCES"), { code: "EACCES" })
      return readdirSync(name)
    },
  })
  assert.ok(!visited.includes(link) && !visited.includes(mount))
  assert.deepEqual(
    files.map((r) => r.path),
    [keep],
  )
  assert.deepEqual(
    directories.map((r) => r.path),
    [join(root, "good")],
  )
  assert.ok(lines.some((l) => l.includes("다른 볼륨") && l.includes(mount)))
  assert.ok(lines.some((l) => l.includes(denied) && l.includes("EACCES")))
  assert.ok(lines.some((l) => l.includes(JSON.stringify(join(root, "bad"))) && l.includes("미확인")))
  assert.ok(lines.some((l) => l.includes("20개 중 1개 표시")))
  assert.throws(() => withUnreadable(".", () => surveyData(root, () => {})), /EACCES/)
})

test("폴더가 열거 직전이나 직후에 링크로 바뀌면 바깥 항목을 읽지 않고 정상 가지는 유지한다", () => {
  for (const when of ["stat", "names", "children"]) {
    const box = new Sandbox()
    const root = box.home
    const dir = join(root, "swap")
    const outside = join(box.root, "outside")
    write(join(dir, "inside"))
    write(join(outside, "outside-only"))
    const good = write(join(root, "good"))
    const lines: string[] = []
    const visited: string[] = []
    const swap = () => {
      renameSync(dir, join(box.root, "old"))
      symlinkSync(outside, dir)
    }
    const initial = process.cwd()
    const { files, directories } = surveyData(root, (l) => lines.push(l), {
      stat: (p, relative = p) => {
        visited.push(p)
        const info = stat(relative)
        if (p === dir && when === "stat") swap()
        if (p === join(dir, "inside") && when === "children") swap()
        return info
      },
      names: (p, relative = p) => {
        if (p === dir && when === "names") swap()
        return readdirSync(relative)
      },
    })
    assert.equal(process.cwd(), initial)
    assert.deepEqual(
      files.map((row) => row.path),
      [good],
    )
    assert.deepEqual(directories, [])
    assert.ok(!visited.includes(join(dir, "outside-only")))
    assert.ok(lines.some((line) => line.includes(dir) && line.includes("미확인")))
  }
})

test("상위 폴더가 링크로 교체되면 복귀한 위치를 확인하기 전에 자식 정보를 읽지 않는다", () => {
  const box = new Sandbox()
  const root = box.home
  const parent = join(root, "parent")
  const inner = join(parent, "inner")
  const outside = join(box.root, "outside")
  write(join(inner, "inside"))
  write(join(outside, "inner", "other"))
  const keep = write(join(root, "keep"))
  const original = fs.lstatSync
  const seen: string[] = []
  const lines: string[] = []
  const initial = process.cwd()
  fs.lstatSync = ((name, ...args) => {
    if (process.cwd() === outside && name !== ".") seen.push(String(name))
    return Reflect.apply(original, fs, [name, ...args])
  }) as typeof original
  syncBuiltinESMExports()
  try {
    const { files, directories } = surveyData(root, (l) => lines.push(l), {
      stat: (_, name) => stat(name),
      names: (p, name) => {
        if (p === inner) {
          renameSync(parent, join(box.root, "old"))
          symlinkSync(outside, parent)
        }
        return readdirSync(name)
      },
    })
    assert.deepEqual(seen, [])
    assert.deepEqual(
      files.map((row) => row.path),
      [keep],
    )
    assert.deepEqual(directories, [])
    assert.ok(lines.some((l) => l.includes(parent) && l.includes("미확인")))
  } finally {
    fs.lstatSync = original
    syncBuiltinESMExports()
  }
  assert.equal(process.cwd(), initial)
})

test("하드 링크는 파일 순위와 각 폴더에서 한 번만 세고 서로 다른 하위 폴더는 독립적으로 잰다", () => {
  const root = new Sandbox().home
  const parent = join(root, "parent")
  const left = join(parent, "a")
  const right = join(parent, "b")
  const first = write(join(left, "first"), "x".repeat(65536))
  linkSync(first, join(left, "second"))
  write(join(right, "empty"))
  linkSync(first, join(right, "third"))
  const { files, directories } = surveyData(root, () => {}, {
    stat: (_, name) => stat(name),
    names: (_, name) => readdirSync(name).reverse(),
  })
  const bytes = (p: string) => Number(stat(p).blocks) * 512
  assert.deepEqual(
    files.map((r) => r.path),
    [first, join(right, "empty")],
  )
  const sizes = new Map(directories.map((r) => [r.path, r.bytes]))
  assert.equal(sizes.get(left), bytes(left) + bytes(first))
  assert.equal(sizes.get(right), bytes(right) + bytes(first) + bytes(join(right, "empty")))
  assert.equal(sizes.get(parent), bytes(parent) + bytes(left) + bytes(right) + bytes(first) + bytes(join(right, "empty")))
})
