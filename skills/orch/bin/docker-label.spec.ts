// docker 래퍼 실행기(docker-label)가 진짜 docker 를 고르고 끝난 모양을 종료 코드로 바꾸는 방식을 본다.
// 라벨을 붙일지 정하는 규칙과 진입점 찾기는 scripts/lib/launch/docker-wrapper.spec.ts 가 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { chmodSync, writeFileSync } from "node:fs"
import { EventEmitter } from "node:events"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { inProcess } from "../tests/helpers/in-process.ts"

type Launcher = {
  realDocker: (self: string, pathValue: string) => string | null
  commandFor: (self: string, argv: string[], pathValue: string) => string[] | null
  run: (file: string, args: string[], start: () => EventEmitter) => void
}
const LAUNCHER = fileURLToPath(new URL("./docker-label", import.meta.url))
const launcher = (await import(LAUNCHER)) as Launcher

function fakeDocker(dir: string): string {
  const file = join(dir, "docker")
  writeFileSync(file, "#!/bin/sh\n")
  chmodSync(file, 0o755)
  return file
}

test("PATH 의 . 에서 찾은 docker 는 PATH 를 다시 찾지 않는 경로로 낸다", async (t) => {
  const dir = tempDir("docker-label-", t)
  fakeDocker(dir)
  let found: string | null = null
  await inProcess(
    () => {
      found = launcher.realDocker(LAUNCHER, ["/no-such-dir", "."].join(delimiter))
      return 0
    },
    { cwd: dir },
  )
  // 이름만 넘기면 spawn 이 PATH 를 처음부터 다시 찾아 앞에 있는 래퍼를 또 고른다
  assert.equal(found, "./docker")
})

test("작업 폴더가 지워졌으면 라벨을 정하는 진입점을 거치지 않고 진짜 docker 를 실행한다", (t) => {
  const real = fakeDocker(tempDir("docker-label-", t))
  const pathValue = join(real, "..")
  assert.equal(launcher.commandFor(LAUNCHER, ["run", "img"], pathValue)?.at(-3), real)
  t.mock.method(process, "cwd", () => {
    throw new Error("ENOENT: process.cwd failed")
  })
  assert.deepEqual(launcher.commandFor(LAUNCHER, ["run", "img"], pathValue), [real, "run", "img"])
})

test("진짜 docker 를 띄우지 못하면 뒤따르는 close 의 음수 코드 대신 127 이다", (t) => {
  t.mock.method(process, "on", () => process)
  const write = t.mock.method(process.stderr, "write", () => true)
  const before = process.exitCode
  try {
    const child = new EventEmitter()
    launcher.run("/bin/docker", ["ps"], () => child)
    child.emit("error", new Error("spawn ENOENT"))
    child.emit("close", -2, null)
    assert.equal(process.exitCode, 127)
    assert.match(String(write.mock.calls[0].arguments[0]), /실행하지 못했다/)
    // 띄운 뒤에 신호를 전하지 못한 오류는 docker 의 종료 코드를 가리지 않는다
    const other = Object.assign(new EventEmitter(), { pid: 1 })
    launcher.run("/bin/docker", ["ps"], () => other)
    other.emit("error", new Error("kill EPERM"))
    other.emit("close", 42, null)
    assert.equal(process.exitCode, 42)
    assert.match(String(write.mock.calls[1].arguments[0]), /신호를 전하지 못했다: kill EPERM/)
    assert.equal(write.mock.callCount(), 2)
  } finally {
    process.exitCode = before
  }
})
