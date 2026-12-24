// 읽는 쪽이 출력을 먼저 닫았을 때(`orch queue merge 101 102 | head -1`) 큐가 끝까지 도는지 본다.
// 진입점이 거는 처리(outliveReaders)를 가짜 출력으로 부른다. 진짜 stdout 에 오류를 보내면 테스트 실행기의 보고가 끊긴다.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { outliveReaders } from "./merge_queue.ts"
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
  }
})
