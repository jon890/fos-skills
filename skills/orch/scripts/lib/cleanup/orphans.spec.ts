// 끊긴 worker 의 워크트리에 남은 부모 없는 프로세스 찾기(lib/cleanup/orphans.ts)를 본다. docs/features/orch/machine-load/spec.md REQ9.
// ps, lsof 출력을 주입한다. 기본 대역은 run 가짜로 어떤 명령을 부르는지만 본다. 부모를 잃은 프로세스가 launchd 로 가는 것은 운영체제의 동작이다.

import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withRun } from "../proc.ts"
import type { RunOptions } from "../proc.ts"
import { orphanNote, orphansAt } from "./orphans.ts"
import type { OrphanHost } from "./orphans.ts"

function host(ps: string, lsof: string, lsofCode = 0): OrphanHost & { asked: number[][] } {
  const asked: number[][] = []
  return {
    asked,
    ps: () => ({ code: 0, stdout: ps, stderr: "" }),
    lsof: (pids) => {
      asked.push(pids)
      return { code: lsofCode, stdout: lsof, stderr: lsofCode > 1 ? "boom" : "" }
    },
  }
}

test("부모가 1 인 프로세스만 lsof 로 묻고, 작업 폴더가 워크트리나 그 아래인 것만 고른다", (t) => {
  const dir = realpathSync(tempDir("orphans-", t))
  const ps = [`  10     1 node vitest --watch`, `  11   500 node child-of-agent`, `  12     1 /usr/libexec/daemon`, `  13     1 sleep 999`].join("\n")
  const lsof = [`p10`, `fcwd`, `n${dir}/pkg`, `p12`, `fcwd`, `n/`, `p13`, `fcwd`, `n${dir}-other`].join("\n")
  const h = host(ps, lsof)
  const found = orphansAt(dir, h)
  assert.deepEqual(h.asked, [[10, 12, 13]])
  assert.deepEqual(found, { ok: true, orphans: [{ pid: 10, command: "node vitest --watch", cwd: `${dir}/pkg` }] })
})

test("lsof 가 1 로 끝나도(그사이 끝난 pid) 찾은 것을 낸다. 부모 없는 프로세스가 없으면 lsof 를 부르지 않는다", (t) => {
  const dir = realpathSync(tempDir("orphans-", t))
  const found = orphansAt(dir, host("  10     1 node x", `p10\nn${dir}`, 1))
  assert.equal(found.ok && found.orphans.length, 1)
  const none = host("  11   500 node y", "")
  assert.deepEqual(orphansAt(dir, none), { ok: true, orphans: [] })
  assert.deepEqual(none.asked, [])
})

test("lsof 가 실패하면 빈 목록이 아니라 조회 실패로 내고, 알림 글에 그 이유의 첫 줄만 적는다", () => {
  const failing: OrphanHost = { ps: () => ({ code: 0, stdout: "  10     1 node x", stderr: "" }), lsof: () => ({ code: 2, stdout: "", stderr: "boom\nsecond line" }) }
  const found = orphansAt("/nope", failing)
  assert.equal(found.ok, false)
  const note = orphanNote(found)
  assert.match(note, /남은 프로세스 조회 실패: lsof 종료 코드 2: boom$/)
  assert.ok(!note.includes("\n"))
})

test("lsof 가 1 로 끝나고 프로세스 줄 없이 오류만 냈으면(옵션 오류 같은 것) 없음이 아니라 조회 실패다", () => {
  const failing: OrphanHost = { ps: () => ({ code: 0, stdout: "  10     1 node x", stderr: "" }), lsof: () => ({ code: 1, stdout: "", stderr: "lsof: unknown option" }) }
  assert.deepEqual(orphansAt("/nope", failing), { ok: false, error: "lsof 종료 코드 1: lsof: unknown option" })
})

test("ps 가 실패하면 남은 프로세스가 없다고 하지 않고 조회 실패로 낸다", () => {
  const failing: OrphanHost = { ps: () => ({ code: 1, stdout: "", stderr: "ps: denied" }), lsof: () => assert.fail("lsof 를 부르면 안 된다") }
  assert.deepEqual(orphansAt("/nope", failing), { ok: false, error: "ps 종료 코드 1: ps: denied" })
})

test("lsof 의 오류 출력은 1 로 끝나고 찾은 프로세스가 하나도 없을 때만 조회 실패다", (t) => {
  const dir = realpathSync(tempDir("orphans-", t))
  const read = (code: number, stdout: string, stderr: string) => orphansAt(dir, { ps: () => ({ code: 0, stdout: "  10     1 node x", stderr: "" }), lsof: () => ({ code, stdout, stderr }) })
  const found = read(1, `p10\nfcwd\nn${dir}`, "lsof: WARNING: can't stat()")
  assert.equal(found.ok && found.orphans.length, 1)
  for (const [code, stderr] of [
    [0, "lsof: WARNING: can't stat()"],
    [1, ""],
    [1, "\n"],
  ] as const)
    assert.deepEqual(read(code, "", stderr), { ok: true, orphans: [] }, `${code} ${JSON.stringify(stderr)}`)
})

test("lsof 가 묻지 않은 프로세스를 함께 내도 부모가 있는 프로세스는 남은 것으로 알리지 않는다", (t) => {
  const dir = realpathSync(tempDir("orphans-", t))
  const found = orphansAt(dir, host("  10     1 node x\n  11   500 node child-of-agent", `p10\nn${dir}\np11\nn${dir}`))
  assert.deepEqual(found.ok && found.orphans.map(({ pid }) => pid), [10])
})

test("알림 글은 PID, 명령줄, kill 명령을 적고 남은 프로세스가 없으면 비어 있다", () => {
  assert.equal(orphanNote({ ok: true, orphans: [] }), "")
  const note = orphanNote({
    ok: true,
    orphans: [
      { pid: 42, command: "node server.js", cwd: "/w" },
      { pid: 43, command: "x".repeat(300), cwd: "/w" },
    ],
  })
  assert.match(note, /남은 프로세스 2 개\(부모 없음, 루프는 끄지 않는다\): 42 node server\.js \(끄기: kill 42\); 43 x+… \(끄기: kill 43\)/)
})

test("기본 대역은 ps 로 부모를 읽고 부모가 1 인 pid 만 lsof 로 작업 폴더를 묻는다. 찾기만 하고 끄지 않는다", (t) => {
  const dir = realpathSync(tempDir("orphans-real-", t))
  const calls: [string[], RunOptions | undefined][] = []
  const found = withRun(
    (argv, opts) => {
      calls.push([argv, opts])
      if (argv[0] === "ps") return { code: 0, stdout: `  77     1 sleep 60\n  78   500 node x\n`, stderr: "", timedOut: false }
      if (argv[0] === "lsof") return { code: 0, stdout: `p77\nfcwd\nn${dir}\n`, stderr: "", timedOut: false }
      return { code: 127, stdout: "", stderr: "unexpected", timedOut: false }
    },
    () => orphansAt(dir),
  )
  assert.deepEqual(found, { ok: true, orphans: [{ pid: 77, command: "sleep 60", cwd: dir }] })
  assert.deepEqual(
    calls.map(([argv]) => argv),
    [
      ["ps", "-axo", "pid=,ppid=,command="],
      ["lsof", "-a", "-d", "cwd", "-Fpn", "-p", "77"],
    ],
  )
  assert.deepEqual(calls[0][1]?.env, { LC_ALL: "C" })
})
