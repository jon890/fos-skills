// end_processes 와 survey_sessions --process-json-out 의 명령 경계 테스트. ps 와 kill 은 가짜라 실제 프로세스를 끝내지 않는다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { Sandbox, write } from "./helpers.ts"

type P = { pid: number; ppid?: number; day?: string; command: string }
const START = "Thu Dec 24 06:21:49 2026"
const started = (p: P) => (p.day ? START.replace("24", p.day) : START)
const HELPER = "node /ide/oxide-helper.js"
const helpers: P[] = Array.from({ length: 10 }, (_, i) => ({ pid: 900_100 + i, command: HELPER }))
const SESSION: P = { pid: 900_001, command: "claude --resume oxide-helper.js" }

function setup(procs: P[] = [SESSION, ...helpers]) {
  const box = new Sandbox()
  let now: P[] | null = procs
  const killed: string[][] = []
  box.builtin("ps", ({ args }) => {
    if (now === null) return { code: 1 }
    const row = args.includes("pid=,ppid=,lstart=,command=") ? (p: P) => `${p.pid} ${p.ppid ?? 1} ${started(p)} ${p.command}` : (p: P) => `${p.pid} ${p.ppid ?? 1} 01:00 ?? 10 0.0 ${p.command}`
    return { stdout: `${now.map(row).join("\n")}\n` }
  })
  box.builtin("kill", ({ args }) => {
    killed.push(args)
    now = now!.filter((p) => String(p.pid) !== args[1])
    return {}
  })
  const json = join(box.root, "p.json")
  const survey = () => box.run("survey_sessions", ["--process-json-out", json])
  const end = (...args: string[]) => box.run("end_processes", [json, ...args])
  return { box, json, survey, end, killed, set: (next: P[] | null) => (now = next) }
}

describe("프로세스 종료", () => {
  test("조사가 묶음 번호와 PID 를 보이고, dry-run 은 신호를 보내지 않으며, --apply 는 고른 묶음만 끝낸다", () => {
    const s = setup()
    const done = s.survey()
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes(`\n묶음 1: PID ${helpers.map((h) => h.pid).join(", ")}\n`), done.stdout)
    const dry = s.end("--group", "1")
    assert.equal(dry.code, 0, dry.stderr)
    assert.ok(dry.stdout.startsWith("## dry-run"))
    assert.deepEqual(s.killed, [])
    const applied = s.end("--group", "1", "--apply")
    assert.equal(applied.code, 0, applied.stdout)
    // 명령줄에 helper 이름이 든 세션은 끝내지 않는다
    assert.deepEqual(
      s.killed,
      helpers.map((h) => ["-TERM", String(h.pid)]),
    )
  })

  test("PID 를 여럿 주면 하나씩 끝낸다", () => {
    const s = setup()
    s.survey()
    s.end("--pid", "900001", "--pid", "900100", "--apply")
    assert.deepEqual(s.killed, [
      ["-TERM", "900001"],
      ["-TERM", "900100"],
    ])
  })

  test("시작 시각이나 명령이 조사 때와 다르거나, 이미 없거나, 목록을 읽지 못하면 끝내지 않는다", () => {
    for (const [next, why, code] of [
      [[{ ...SESSION, day: "25" }], "조사 때와 다른 프로세스다", 0],
      [[{ ...SESSION, command: "postgres" }], "조사 때와 다른 프로세스다", 0],
      [[{ pid: 5, command: "x" }], "이미 끝났다", 0],
      [null, "프로세스 목록을 확인하지 못함", 1],
    ] as [P[] | null, string, number][]) {
      const s = setup()
      s.survey()
      s.set(next)
      const done = s.end("--pid", "900001", "--apply")
      assert.equal(done.code, code)
      assert.ok(done.stdout.includes(why), done.stdout)
      assert.deepEqual(s.killed, [])
    }
  })

  test("현재 세션과 조상은 목록에 쓰지 않고, 목록에 있어도 끝내지 않는다", () => {
    const parent: P = { pid: process.ppid, command: "claude" }
    const s = setup([parent, SESSION])
    s.survey()
    assert.deepEqual(
      JSON.parse(readFileSync(s.json, "utf8")).processes.map((p: P) => p.pid),
      [SESSION.pid],
    )
    write(s.json, JSON.stringify({ processes: [{ pid: parent.pid, started: START, command: parent.command, group: null }] }))
    const done = s.end("--pid", String(parent.pid), "--apply")
    assert.ok(done.stdout.includes("현재 세션이나 그 조상이다"), done.stdout)
    assert.deepEqual(s.killed, [])
  })

  test("같은 명령줄의 에이전트 세션이 묶음에 들어도 --group 으로는 끝내지 않는다", () => {
    const s = setup(helpers.map((h) => ({ ...h, command: "claude" })))
    s.survey()
    const done = s.end("--group", "1", "--apply")
    assert.ok(done.stdout.includes("에이전트 세션은 --pid 로만 고른다"), done.stdout)
    assert.deepEqual(s.killed, [])
  })

  test("신호 뒤에도 남으면 1 이고, 고르지 않았거나 목록에 없는 값은 2 다", () => {
    const s = setup()
    s.survey()
    for (const args of [[], ["--pid", "77"], ["--group", "9"]]) assert.equal(s.end(...args, "--apply").code, 2, args.join(" "))
    s.box.builtin("kill", () => ({}))
    const done = s.end("--pid", "900001", "--apply")
    assert.equal(done.code, 1)
    assert.ok(done.stdout.includes("신호 보냄 1개, 아직 남음 1개"), done.stdout)
  })

  test("시작 시각을 읽지 못하면 목록을 쓰지 않는다", () => {
    const s = setup()
    s.set(null)
    assert.equal(s.survey().code, 1)
  })
})
