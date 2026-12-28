// launch-worker 의 --worktree 빈 셸 닫기(closeIdleShells). 터미널 목록, 프로세스, 닫기는 가짜로 넘긴다.
// 2026-12-07 ai-analysis: Orca 가 다시 연 빈 셸 하나로 대기열의 이어 받기가 「터미널이 남아 있다」 로 거부돼 빠졌다
import assert from "node:assert/strict"
import { test } from "node:test"
import { realpathSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { closeIdleShells, type IdleShellIo } from "./launch-worker.ts"
import type { Holder, ShellTerminal } from "../lib/cleanup/idle-shells.ts"

const zsh = (pid: string): Holder => ({ pid, command: "-zsh", hasChildren: false })

function world(terminals: ShellTerminal[] | null, holders: Holder[], fails: string[] = []) {
  const closed: string[] = []
  const io: IdleShellIo = {
    terminals: () => terminals,
    holders: () => holders,
    close: (handle) => {
      if (fails.includes(handle)) return false
      closed.push(handle)
      return true
    },
  }
  return { io, closed }
}

function captured(work: () => string[]): { result: string[]; stdout: string } {
  const write = process.stdout.write.bind(process.stdout)
  let stdout = ""
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  }) as typeof process.stdout.write
  try {
    return { result: work(), stdout }
  } finally {
    process.stdout.write = write
  }
}

test("에이전트 없는 빈 셸만 남은 워크트리는 띄우기 전에 그 셸을 닫고 LAUNCH-SHELL 줄을 낸다", () => {
  const wt = realpathSync(tempDir())
  const { io, closed } = world([{ handle: "t1", title: "Terminal 1", worktreePath: wt }], [zsh("11")])
  const { result, stdout } = captured(() => closeIdleShells(wt, "", io))
  assert.deepEqual(result, ["t1"])
  assert.deepEqual(closed, ["t1"])
  assert.match(stdout, /^LAUNCH-SHELL t1 /m)
})

test("Orca 가 링크로 적은 경로를 줘도 같은 워크트리의 빈 셸을 닫는다", () => {
  const wt = realpathSync(tempDir())
  const link = join(realpathSync(tempDir()), "link")
  symlinkSync(wt, link)
  const { io, closed } = world([{ handle: "t1", title: "Terminal 1", worktreePath: link }], [zsh("11")])
  assert.deepEqual(captured(() => closeIdleShells(wt, "", io)).result, ["t1"])
  assert.deepEqual(closed, ["t1"])
})

test("에이전트 터미널이나 일하는 프로세스가 있으면 아무것도 닫지 않아 뒤의 검사가 지금처럼 거부한다", () => {
  const wt = realpathSync(tempDir())
  const cases: { name: string; terminals: ShellTerminal[]; holders: Holder[] }[] = [
    {
      name: "에이전트 터미널",
      terminals: [
        { handle: "t1", worktreePath: wt },
        { handle: "t2", worktreePath: wt, agentIdentity: "claude" },
      ],
      holders: [zsh("11")],
    },
    { name: "자식이 있는 셸", terminals: [{ handle: "t1", worktreePath: wt }], holders: [{ pid: "11", command: "-zsh", hasChildren: true }] },
    { name: "그 경로를 쓰는 프로세스 없음", terminals: [{ handle: "t1", worktreePath: wt }], holders: [] },
  ]
  for (const item of cases) {
    const { io, closed } = world(item.terminals, item.holders)
    assert.deepEqual(closeIdleShells(wt, "", io), [], item.name)
    assert.deepEqual(closed, [], item.name)
  }
})

test("셸이 끝난 탭만 남은 워크트리도 띄우기 전에 그 탭을 닫고, 연결만 끊긴 터미널은 남긴다", () => {
  const wt = realpathSync(tempDir())
  const lost = { handle: "t1", worktreePath: wt, connected: false }
  const exited = world([{ ...lost, verdict: "exited" }], [])
  assert.deepEqual(captured(() => closeIdleShells(wt, "", exited.io)).result, ["t1"])
  assert.deepEqual(exited.closed, ["t1"])
  const cut = world([lost], [])
  assert.deepEqual(closeIdleShells(wt, "", cut.io), [])
  assert.deepEqual(cut.closed, [])
})

test("닫기 바로 앞에서 끝난 탭의 셸이 다시 열려 있거나 목록을 읽지 못하면 아무것도 닫지 않는다", () => {
  const wt = realpathSync(tempDir())
  const exited = { handle: "t1", worktreePath: wt, connected: false, verdict: "exited" }
  // 작업 폴더가 다른 셸이 다시 열려 프로세스 목록에는 보이지 않는다
  const again: [string, ShellTerminal[] | null][] = [
    ["셸이 다시 열림", [{ handle: "t1", worktreePath: wt, connected: true }]],
    ["목록을 읽지 못함", null],
  ]
  for (const [name, second] of again) {
    const { io, closed } = world([exited], [])
    const lists: (ShellTerminal[] | null)[] = [[exited], second]
    io.terminals = () => (lists.length ? lists.shift()! : assert.fail("더 읽었다"))
    assert.deepEqual(closeIdleShells(wt, "", io), [], name)
    assert.deepEqual(closed, [], name)
    assert.equal(lists.length, 0, `${name}: 닫기 앞에서 다시 읽는다`)
  }
})

test("앞의 끝난 탭을 닫는 동안 뒤 탭의 셸이 다시 열리면 뒤 탭은 닫지 않고, 닫은 것만 알린다", () => {
  const wt = realpathSync(tempDir())
  const dead = (handle: string) => ({ handle, worktreePath: wt, connected: false, verdict: "exited" })
  const { io, closed } = world([], [])
  io.terminals = () => (closed.length ? [{ handle: "t2", worktreePath: wt, connected: true }] : [dead("t1"), dead("t2")])
  const { result, stdout } = captured(() => closeIdleShells(wt, "", io))
  assert.deepEqual([result, closed], [["t1"], ["t1"]])
  assert.match(stdout, /^LAUNCH-SHELL t1 /m)
})

test("--terminal 로 이어 쓸 터미널은 판정에서 빼고 닫지 않는다", () => {
  const wt = realpathSync(tempDir())
  const { io, closed } = world(
    [
      { handle: "reuse", worktreePath: wt },
      { handle: "t1", worktreePath: wt },
    ],
    [zsh("11")],
  )
  assert.deepEqual(captured(() => closeIdleShells(wt, "reuse", io)).result, ["t1"])
  assert.deepEqual(closed, ["t1"])
})

test("터미널 목록을 읽지 못하거나 다른 워크트리의 터미널뿐이면 닫지 않고, 닫기에 실패한 셸은 닫은 목록에 넣지 않는다", () => {
  const wt = realpathSync(tempDir())
  assert.deepEqual(closeIdleShells(wt, "", world(null, [zsh("11")]).io), [])
  const other = world([{ handle: "t9", worktreePath: `${wt}-other` }], [zsh("11")])
  assert.deepEqual(closeIdleShells(wt, "", other.io), [])
  assert.deepEqual(other.closed, [])
  const failing = world([{ handle: "t1", worktreePath: wt }], [zsh("11")], ["t1"])
  const { result, stdout } = captured(() => closeIdleShells(wt, "", failing.io))
  assert.deepEqual(result, [])
  assert.equal(stdout, "")
})
