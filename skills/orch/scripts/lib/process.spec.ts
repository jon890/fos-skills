// lib/process.ts 의 생존 판정과 작업 디렉터리 점유 판정을 본다. 프로세스를 띄우지 않는다.
// process.kill 은 t.mock 으로, lsof 는 lib/proc 의 withRun 으로 답한다. 실제 신호와 lsof 동작은 운영체제가 맡는 것으로 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { alive, cwdHolders, identity, sameIdentity, sameProcess, withPidTable } from "./process.ts"
import { childEnv, withRun } from "./proc.ts"
import type { Runner, RunResult } from "./proc.ts"

let tmp: string

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "lib-process-"))
})

after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function errno(code: string): Error {
  return Object.assign(new Error(code), { code })
}

describe("alive", () => {
  test("자기 pid 는 살아 있다", () => {
    assert.equal(alive(process.pid), true)
  })

  test("process.kill 이 EPERM 을 내면 살아 있고 ESRCH 면 죽었다", (t) => {
    const kill = t.mock.method(process, "kill", () => {
      throw errno("EPERM")
    })
    assert.equal(alive(4242), true)
    kill.mock.mockImplementation(() => {
      throw errno("ESRCH")
    })
    assert.equal(alive(4242), false)
  })

  test("정수가 아니거나 1 미만인 pid 는 process.kill 이 성공하더라도 false 다", (t) => {
    // process.kill(0, 0) 은 자기 프로세스 그룹에 보내져 늘 성공한다. 그 성공에 기대지 않는지 본다.
    t.mock.method(process, "kill", () => true)
    for (const pid of [0, -1, 1.5, Number.NaN]) assert.equal(alive(pid), false, `pid ${pid} 가 살아 있다고 나왔다`)
  })
})

describe("프로세스 식별", () => {
  test("저장 형식을 바꾸지 않는다. 옛 버전은 글자가 같아야 살아 있다고 본다", () => {
    const seen: unknown[] = []
    const line = "Mon Dec 14 09:00:00 2026 node finish-pr.ts 77"
    const saved = withRun(
      (argv, opts) => {
        seen.push([argv.slice(1), opts?.env])
        return result({ stdout: `${line}\n` })
      },
      () => identity(process.pid),
    )
    assert.equal(saved, line)
    // TZ 를 지워 시스템 시간대로 읽는다. UTC 같은 고정 시간대를 넣으면 옛 버전이 저장하는 값과 글자가 달라진다
    assert.deepEqual(seen, [[["-p", String(process.pid), "-o", "lstart=", "-o", "command="], { LC_ALL: "C", TZ: undefined }]])
  })

  test("가장 먼 두 시간대로 적힌 값끼리도 같은 프로세스로 본다", () => {
    // 로스앤젤레스와 서울은 17시간, 가장 먼 두 시간대(UTC-12 와 UTC+14)는 26시간 차이다
    assert.equal(sameIdentity("Mon Dec 14 09:00:00 2026 node finish-pr.ts 77", "Sun Dec 13 16:00:00 2026 node finish-pr.ts 77"), true)
    assert.equal(sameIdentity("Sun Dec 13 12:00:00 2026 node finish-pr.ts 77", "Mon Dec 14 14:00:00 2026 node finish-pr.ts 77"), true)
  })

  const now = "Mon Dec 14 00:00:00 2026 node finish-pr.ts 77"
  test("다른 시간대로 적힌 옛 값은 같은 프로세스로 본다", () => {
    for (const saved of [now, "Mon Dec 14 09:00:00 2026 node finish-pr.ts 77", "Sun Dec 13 16:00:00 2026 node finish-pr.ts 77", "Mon Dec 14 05:45:00 2026 node finish-pr.ts 77"])
      assert.equal(sameIdentity(saved, now), true, saved)
  })

  test("명령줄이 다르거나, 시간대 차이로 볼 수 없는 시각이거나, 프로세스가 없으면 다른 프로세스다", () => {
    for (const saved of ["Mon Dec 14 09:00:00 2026 node other.ts", "Mon Dec 14 09:00:01 2026 node finish-pr.ts 77", "Sat Dec 12 00:00:00 2026 node finish-pr.ts 77", "앞 실행"])
      assert.equal(sameIdentity(saved, now), false, saved)
    assert.equal(sameIdentity(now, null), false)
  })
})

// lsof 는 lib/proc 의 run 으로 부른다. 테스트는 withRun 으로 답을 주고, 부른 argv 를 남긴다
function withLsof<T>(answer: RunResult, action: () => T): { value: T; calls: string[][] } {
  const calls: string[][] = []
  const value = withRun((argv) => {
    calls.push(argv)
    return answer
  }, action)
  return { value, calls }
}

const result = (fields: Partial<RunResult>): RunResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...fields })

describe("cwdHolders", () => {
  test("dir 과 그 하위를 쥔 프로세스만 pid 와 cwd 로 낸다. dir 은 실경로로 비교한다", () => {
    const target = join(tmp, "wt")
    mkdirSync(target)
    const real = realpathSync(target)
    // lsof -Fpn 의 실제 출력 꼴이다. p 줄이 pid, f 줄이 파일 종류(cwd), n 줄이 경로다
    const listing = ["p100", "fcwd", `n${real}`, "p200", "fcwd", `n${real}/sub`, "p300", "fcwd", `n${real}x`, "p400", "fcwd", "n/elsewhere"].join("\n") + "\n"
    const { value, calls } = withLsof(result({ stdout: listing }), () => cwdHolders(target))
    assert.deepEqual(value, {
      ok: true,
      holders: [
        { pid: 100, cwd: real },
        { pid: 200, cwd: `${real}/sub` },
      ],
    })
    assert.deepEqual(calls, [["lsof", "-d", "cwd", "-Fpn"]])
  })

  test("대소문자가 다른 경로로 물어도 실제 이름을 쥔 프로세스를 찾는다", (t) => {
    // 대소문자를 가리지 않는 macOS 디스크의 realpath 를 흉내 낸다
    t.mock.method(realpathSync, "native", (path: string) => path.replace("/case-wt", "/Case-WT"))
    const listing = `p100\nfcwd\nn${join(tmp, "Case-WT", "sub")}\n`
    const { value } = withLsof(result({ stdout: listing }), () => cwdHolders(join(tmp, "case-wt")))
    assert.deepEqual(value, { ok: true, holders: [{ pid: 100, cwd: join(tmp, "Case-WT", "sub") }] })
  })

  test("lsof 가 낸 경로도 실제 이름으로 맞추고, 경로가 아닌 값은 세지 않는다", () => {
    const target = realpathSync(mkdtempSync(join(tmp, "named-")))
    symlinkSync(target, `${target}-link`)
    const listing = `p100\nfcwd\nn${target}-link\np200\nfcwd\nnunknown\n`
    assert.deepEqual(withLsof(result({ stdout: listing }), () => cwdHolders(target)).value, { ok: true, holders: [{ pid: 100, cwd: target }] })
    assert.deepEqual(withLsof(result({ stdout: "p200\nfcwd\nnunknown\n" }), () => cwdHolders(process.cwd())).value, { ok: true, holders: [] })
  })

  test("lsof 는 UTF-8 로캘로 불러 한글 경로를 글자 그대로 받는다", () => {
    const locales: (string | undefined)[] = []
    withRun(
      (_argv, opts) => {
        locales.push(opts?.env?.LC_ALL)
        return result({ code: 1 })
      },
      () => cwdHolders(tmp),
    )
    assert.match(String(locales[0]), /\.UTF-8$/)
  })

  test("lsof 가 1 로 끝나면 맞는 프로세스가 없는 것이라 빈 목록이다", () => {
    assert.deepEqual(withLsof(result({ code: 1 }), () => cwdHolders(tmp)).value, { ok: true, holders: [] })
  })

  test("lsof 가 2 로 끝나면 ok: false 다", () => {
    const r = withLsof(result({ code: 2, stderr: "lsof: 실패" }), () => cwdHolders(tmp)).value
    assert.equal(r.ok, false)
    assert.match(!r.ok ? r.error : "", /lsof 종료 코드 2.*lsof: 실패/)
  })

  test("lsof 를 실행하지 못하면(run 의 127) ok: false 다", () => {
    assert.equal(withLsof(result({ code: 127, stderr: "spawnSync lsof ENOENT" }), () => cwdHolders(tmp)).value.ok, false)
  })
})

test("캐시 잠금 확인은 ESRCH 만 종료로 보고 알 수 없는 오류는 남긴다", (t) => {
  const kill = t.mock.method(process, "kill", () => {
    throw errno("EINVAL")
  })
  assert.equal(alive(4242), false)
  assert.equal(alive(4242, { keepOnUnknownError: true }), true)
  kill.mock.mockImplementation(() => {
    throw errno("EPERM")
  })
  assert.equal(alive(4242, { keepOnUnknownError: true }), true)
  kill.mock.mockImplementation(() => {
    throw errno("ESRCH")
  })
  assert.equal(alive(4242, { keepOnUnknownError: true }), false)
})

// 받은 TZ 로 시작 시각을 적는 ps. TZ 가 없으면 이 맥의 시간대를 쓴다
const ps: Runner = (_argv, opts = {}) => ({ code: 0, stdout: `시작 시각(${childEnv(opts.env)?.TZ ?? "맥의 시간대"}) node a.ts\n`, stderr: "", timedOut: false })

test("부르는 쪽의 TZ 가 달라도 같은 프로세스를 같은 값으로 읽고, TZ 없이 저장한 옛 값과 같다", (t) => {
  const saved = process.env.TZ
  t.after(() => {
    if (saved === undefined) delete process.env.TZ
    else process.env.TZ = saved
  })
  const read = (tz?: string) => {
    if (tz === undefined) delete process.env.TZ
    else process.env.TZ = tz
    return withRun(ps, () => identity(process.pid))
  }
  // 옛 버전은 부르는 쪽의 TZ 를 그대로 물려주었다. 보통은 TZ 가 없어 맥의 시간대로 저장돼 있다
  const old = "시작 시각(맥의 시간대) node a.ts"
  assert.deepEqual([read(), read("UTC"), read("America/New_York")], [old, old, old])
})

test("ps 가 실패한 동안에는 같은 프로세스로 보되 기억하지 않아, 다음에 읽은 시작 시각으로 다시 쓰인 pid 를 알아본다", () => {
  const started = Date.parse("Thu Dec 24 01:00:00 2026 UTC")
  let fails = true
  const answer: Runner = () => (fails ? { code: 1, stdout: "", stderr: "ps: 실패\n", timedOut: false } : { code: 0, stdout: "Thu Dec 24 01:00:00 2026\n", stderr: "", timedOut: false })
  const ask = () => withPidTable({ signal: () => {} }, () => withRun(answer, () => sameProcess(900_004_243, started - 3_600_000)))
  assert.equal(ask(), true)
  fails = false
  assert.equal(ask(), false)
})
