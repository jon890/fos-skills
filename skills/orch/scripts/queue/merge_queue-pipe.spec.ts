// 읽는 쪽이 출력을 먼저 닫았을 때(`orch queue merge 101 102 | head -1`) 큐가 끝까지 도는지 본다.
// 진입점이 거는 처리(outliveReaders)를 가짜 출력으로 부른다. 진짜 stdout 에 오류를 보내면 테스트 실행기의 보고가 끊긴다.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import { closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { outliveReaders, relayArgv, relayChild, toNull } from "./merge_queue.ts"
import type { Piped, RelayWorld } from "./merge_queue.ts"
import { endWith } from "./merge-with-finish.ts"

const failure = (code: string) => Object.assign(new Error(`write ${code}`), { code })

// 읽는 쪽이 닫힌 출력. Node 와 같이 쓰기마다 error 이벤트를 나중에 낸다
class ClosedOutput extends EventEmitter {
  write(): Promise<void> {
    return new Promise((resolve, reject) =>
      setImmediate(() => {
        try {
          this.emit("error", failure("EPIPE"))
          resolve()
        } catch (error) {
          reject(error)
        }
      }),
    )
  }
}

for (const fd of [1, 2]) {
  test(`fd ${fd} 를 읽는 쪽이 닫혀도 남은 PR 과 정리를 마치고 원래 종료 코드로 끝난다`, async () => {
    const output = new ClosedOutput()
    // orch 진입점이 먼저 넣는 lib/stdout-pipe.ts 의 처리다. 남아 있으면 큐가 도중에 0 으로 끝난다
    output.on("error", () => assert.fail("process.exit(0) 으로 끝났다"))
    const discarded: number[] = []
    outliveReaders([[output, fd]], (given) => void discarded.push(given))
    const done: string[] = []
    const queue = async () => {
      try {
        for (const pr of ["101", "102"]) {
          await output.write()
          done.push(pr)
        }
        return 1
      } finally {
        done.push("잠금 해제")
      }
    }
    const proc = Object.assign(new EventEmitter(), { exitCode: undefined as number | undefined })
    await endWith(proc, queue())
    assert.deepEqual(done, ["101", "102", "잠금 해제"])
    assert.equal(proc.exitCode, 1)
    // 자식이 닫힌 출력을 물려받지 않게 fd 를 한 번만 바꾼다
    assert.deepEqual(discarded, [fd])
  })
}

test("EPIPE 가 아닌 쓰기 오류는 그대로 던진다", () => {
  const output = new ClosedOutput()
  outliveReaders([[output, 1]], () => assert.fail("fd 를 바꿨다"))
  assert.throws(() => output.emit("error", failure("EIO")), /EIO/)
})

test("머지 큐와 래퍼는 직접 실행할 때만 이 처리를 건다", () => {
  for (const name of ["merge_queue.ts", "merge-with-finish.ts"]) {
    const [before, entry] = readFileSync(new URL(name, import.meta.url), "utf8").split(/^if \((?=directRun\(|import\.meta\.main)/m)
    assert.match(entry, /^ {2}outliveReaders\(\)$/m, name)
    assert.doesNotMatch(before, /^\s*outliveReaders\(\)$/m, name)
    // 머지 전 명령과 정리는 큐가 띄운다. 큐의 진입점이 runInherit 을 relayChild 로 바꿔야 자식이 닫힌 파이프를 물려받지 않는다
    if (name === "merge_queue.ts") assert.match(entry, /withRunInherit\(relayChild, \(\) => main\(/)
  }
})

test("닫힌 출력의 fd 는 같은 번호로 /dev/null 을 가리킨다", (t) => {
  const fd = openSync(join(tempDir("queue-null-", t), "out"), "w")
  t.after(() => closeSync(fd))
  assert.equal(fstatSync(fd).isFile(), true)
  toNull(fd)
  assert.equal(fstatSync(fd).rdev, statSync("/dev/null").rdev)
  assert.equal(fstatSync(fd).isCharacterDevice(), true)
})

test("파이프인 출력만 받아 옮기고, 두 출력이 같은 파이프면 자식도 한 파이프에 쓴다", () => {
  const line = (piped: Piped) => relayArgv(["tool", "인자 하나"], piped)
  // 큐가 끝난 뒤에도 끝까지 읽어야 백그라운드 작업이 SIGPIPE 로 죽지 않는다
  const cat = "trap '' HUP INT TERM PIPE; cat 2>/dev/null; exec cat >/dev/null 2>&1"
  assert.deepEqual(line({ out: true, err: false, same: false }), ["bash", "-c", `exec "$@" > >(${cat})`, "bash", "tool", "인자 하나"])
  assert.equal(line({ out: false, err: true, same: false })[2], `exec "$@" 2> >(exec >&2; ${cat})`)
  assert.equal(line({ out: true, err: true, same: false })[2], `exec "$@" > >(${cat}) 2> >(exec >&2; ${cat})`)
  assert.equal(line({ out: true, err: true, same: true })[2], `exec "$@" > >(${cat}) 2>&1`)
})

// relayChild 가 띄운 것으로 볼 가짜 자식과 큐의 출력. hold 면 출력이 다 쓰였다는 답을 미룬다
function relayWorld(piped: Piped, hold = false) {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, stdout, stderr, kill: () => true })
  const spawned: { argv: string[]; stdio: unknown }[] = []
  const written: string[] = []
  const waiting: (() => void)[] = []
  const sink = (label: string) => ({
    write: (chunk: Buffer | string, done?: () => void) => {
      written.push(`${label}:${chunk}`)
      if (done && hold) waiting.push(done)
      else if (done) setImmediate(done)
    },
  })
  const world: RelayWorld = {
    piped: () => piped,
    spawn: (argv, opts) => {
      spawned.push({ argv, stdio: opts.stdio })
      return child as unknown as ChildProcess
    },
    stdout: sink("1"),
    stderr: sink("2"),
  }
  return { world, child, stdout, stderr, spawned, written, waiting }
}

const turn = () => new Promise((resolve) => setImmediate(resolve))
const BOTH: Piped = { out: true, err: true, same: false }

for (const [label, status, signal, code] of [
  ["종료 코드", 7, null, 7],
  ["신호", null, "SIGKILL", 137],
] as const) {
  test(`자식의 출력을 큐가 다시 쓰고, 끝난 뒤 남은 출력까지 쓴 다음 ${label}를 낸다`, async () => {
    const w = relayWorld(BOTH)
    const done = relayChild(["tool"], {}, w.world)
    w.stdout.write("하나")
    await turn()
    // 끝나기를 기다리지 않고 바로 보인다
    assert.deepEqual(w.written, ["1:하나"])
    w.stderr.write("둘")
    w.child.emit("exit", status, signal)
    await turn()
    w.child.emit("close", status, signal)
    assert.deepEqual(await done, { code, timedOut: false })
    assert.deepEqual(w.written, ["1:하나", "2:둘"])
    assert.deepEqual(w.spawned[0].stdio, ["inherit", "pipe", "pipe"])
  })
}

test("앞 출력을 다 쓸 때까지 자식의 출력을 더 읽지 않는다", async () => {
  const w = relayWorld(BOTH, true)
  const done = relayChild(["tool"], {}, w.world)
  w.stdout.write("하나")
  await turn()
  w.stdout.write("둘")
  await turn()
  assert.deepEqual(w.written, ["1:하나"])
  w.waiting.shift()?.()
  await turn()
  assert.deepEqual(w.written, ["1:하나", "1:둘"])
  w.waiting.shift()?.()
  w.child.emit("exit", 0, null)
  w.child.emit("close", 0, null)
  assert.equal((await done).code, 0)
})

test("백그라운드 손자가 출력을 쥐고 있어도 자식이 끝나면 돌아온다", async () => {
  const w = relayWorld(BOTH)
  const done = relayChild(["tool"], {}, w.world)
  w.child.emit("exit", 0, null)
  assert.deepEqual(await done, { code: 0, timedOut: false })
  w.child.emit("close", 0, null)
})

test("터미널이나 파일로 가는 출력은 명령을 그대로 띄우고 물려준다", async () => {
  const w = relayWorld({ out: false, err: false, same: false })
  const done = relayChild(["tool", "인자"], {}, w.world)
  w.child.emit("exit", 3, null)
  assert.deepEqual(await done, { code: 3, timedOut: false })
  assert.deepEqual(w.spawned, [{ argv: ["tool", "인자"], stdio: ["inherit", "inherit", "inherit"] }])
  w.child.emit("close", 3, null)
})
