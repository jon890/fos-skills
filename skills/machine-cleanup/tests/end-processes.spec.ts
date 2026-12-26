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
    // 목록을 읽지 못하면 고른 프로세스마다 남겼다고 알린다
    const s = setup()
    s.survey()
    s.set(null)
    assert.equal(s.end("--pid", "900001", "--pid", "900100", "--apply").stdout.split("프로세스 목록을 확인하지 못함").length, 3)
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

  test("셸을 거쳐 이 명령을 띄운 세션도 조상으로 보고 --pid 로 골라도 끝내지 않는다", () => {
    const session: P = { pid: 900_300, command: "claude" }
    const s = setup([session, { pid: process.ppid, ppid: session.pid, command: "-zsh" }])
    write(s.json, JSON.stringify({ processes: [{ pid: session.pid, started: START, command: session.command, group: null }] }))
    const done = s.end("--pid", String(session.pid), "--apply")
    assert.ok(done.stdout.includes("현재 세션이나 그 조상이다"), done.stdout)
    assert.deepEqual(s.killed, [])
  })

  test("앞 프로세스를 끝내는 동안 다음 PID 를 다른 프로세스가 쓰기 시작했으면 끝내지 않는다", () => {
    const s = setup()
    s.survey()
    const killed: string[] = []
    s.box.builtin("kill", ({ args }) => {
      killed.push(args[1])
      s.set([{ pid: 900_100, day: "25", command: "postgres" }])
      return {}
    })
    const done = s.end("--pid", "900001", "--pid", "900100", "--apply")
    assert.deepEqual(killed, ["900001"])
    assert.ok(done.stdout.includes("[유지]  900100  조사 때와 다른 프로세스다"), done.stdout)
  })

  test("묶음이 둘이면 --group 으로 고른 묶음만 끝내고 다른 묶음은 남긴다", () => {
    const others: P[] = helpers.map((h) => ({ pid: h.pid + 100, command: "node /ide/other-helper.js" }))
    const s = setup([...helpers, ...others])
    s.survey()
    const listed = JSON.parse(readFileSync(s.json, "utf8")).processes as { pid: number; group: number }[]
    assert.deepEqual([...new Set(listed.map((p) => p.group))].sort(), [1, 2])
    s.end("--group", "2", "--apply")
    assert.deepEqual(
      s.killed.map(([, pid]) => Number(pid)),
      listed.filter((p) => p.group === 2).map((p) => p.pid),
    )
  })

  test("--pid 와 --group 을 함께 주면 묶음의 세션은 PID 로 고른 것만 끝내고, 남긴 세션을 끝나지 않은 것으로 세지 않는다", () => {
    const s = setup(helpers.map((h) => ({ ...h, command: "claude" })))
    s.survey()
    const done = s.end("--pid", "900100", "--group", "1", "--apply")
    assert.deepEqual(s.killed, [["-TERM", "900100"]])
    assert.equal(done.code, 0, done.stdout)
    assert.ok(done.stdout.includes("신호 보냄 1개, 아직 남음 0개"), done.stdout)
  })

  test("이 명령 자신과 1번 프로세스는 조상 목록에 없어도 끝내지 않는다", () => {
    for (const pid of [process.pid, 1]) {
      const s = setup([{ pid, command: "claude" }])
      write(s.json, JSON.stringify({ processes: [{ pid, started: START, command: "claude", group: null }] }))
      const done = s.end("--pid", String(pid), "--apply")
      assert.ok(done.stdout.includes("현재 세션이나 그 조상이다"), done.stdout)
      assert.deepEqual(s.killed, [])
    }
  })

  test("값 하나만 꼴이 틀려도 고른 프로세스까지 끝내지 않는다", () => {
    const s = setup()
    const good = { pid: SESSION.pid, started: START, command: SESSION.command, group: null }
    for (const bad of [null, { ...good, pid: 1.5 }, { ...good, started: 1 }, { ...good, started: "" }, { ...good, command: 1 }, { ...good, command: "" }, { ...good, group: "1" }]) {
      write(s.json, JSON.stringify({ processes: [good, bad] }))
      const done = s.end("--pid", "900001", "--apply")
      assert.equal(done.code, 2, JSON.stringify(bad))
      assert.ok(done.stderr.includes("--process-json-out 형식이 아니다"), done.stderr)
    }
    assert.equal(s.box.run("end_processes").code, 2)
    assert.deepEqual(s.killed, [])
  })

  test("같은 명령줄의 에이전트 세션이 묶음에 들어도 --group 으로는 끝내지 않는다", () => {
    const s = setup(helpers.map((h) => ({ ...h, command: "claude" })))
    s.survey()
    const done = s.end("--group", "1", "--apply")
    assert.ok(done.stdout.includes("에이전트 세션은 --pid 로만 고른다"), done.stdout)
    assert.deepEqual(s.killed, [])
  })

  test("자손에 에이전트 세션이 있는 프로세스는 묶음에서 빠지고 이유를 보인다", () => {
    const logins: P[] = helpers.map((h) => ({ ...h, command: "login -fp me" }))
    const shell: P = { pid: 900_500, ppid: logins[0].pid, command: "-zsh" }
    const s = setup([...logins, shell, { ...SESSION, ppid: shell.pid }])
    const out = s.survey().stdout
    assert.ok(
      out.includes(
        `묶음 1: PID ${logins
          .slice(1)
          .map((l) => l.pid)
          .join(", ")}\n`,
      ),
      out,
    )
    assert.ok(out.includes(`[묶음에서 뺌] PID ${logins[0].pid}  자손에 에이전트 세션이 있다(PID ${SESSION.pid})`), out)
    const done = s.end("--group", "1", "--apply")
    assert.ok(done.stdout.includes(`자손에 에이전트 세션이 있다(PID ${SESSION.pid})`), done.stdout)
    assert.deepEqual(
      s.killed,
      logins.slice(1).map((l) => ["-TERM", String(l.pid)]),
    )
    // 사용자가 PID 로 고르면 자손에 세션이 있어도 끝낸다
    s.end("--pid", String(logins[0].pid), "--apply")
    assert.deepEqual(s.killed.at(-1), ["-TERM", String(logins[0].pid)])
  })

  test("공백이 든 경로의 claude 와 node 로 돌린 codex 도 세션으로 보고 --group 으로 끝내지 않는다", () => {
    for (const command of ["/Users/x/My Apps/bin/claude --resume", "node /opt/homebrew/bin/codex exec"]) {
      const s = setup(helpers.map((h) => ({ ...h, command })))
      s.survey()
      const done = s.end("--group", "1", "--apply")
      assert.ok(done.stdout.includes("에이전트 세션은 --pid 로만 고른다"), done.stdout)
      assert.deepEqual(s.killed, [])
    }
  })

  test("설치 경로(claude/versions/<버전>)로 뜬 세션은 조사 목록에 나오고 --group 으로 끝나지 않는다", () => {
    const command = "/Users/x/.local/share/claude/versions/2.1.358 --resume"
    const s = setup(helpers.map((h) => ({ ...h, command })))
    const out = s.survey().stdout
    assert.ok(out.startsWith("## 에이전트 세션 10개"), out)
    assert.ok(out.includes(`[묶음에서 뺌] PID ${helpers[0].pid}  에이전트 세션이다`), out)
    const done = s.end("--group", "1", "--apply")
    assert.ok(done.stdout.includes("에이전트 세션은 --pid 로만 고른다"), done.stdout)
    assert.deepEqual(s.killed, [])
  })

  test("명령줄에 깨진 UTF-8 이 든 프로세스가 있어도 조사와 종료가 멈추지 않는다", () => {
    const s = setup()
    s.box.builtin("ps", ({ args }) => {
      const head = args.includes("pid=,ppid=,lstart=,command=") ? `1 ${START}` : "1 01:00 ?? 10 0.0"
      return { stdout: Buffer.concat([Buffer.from(`7 ${head} vim `), Buffer.from([0xff, 0xb0]), Buffer.from(`\n900001 ${head} ${SESSION.command}\n`)]) }
    })
    const done = s.survey()
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.startsWith("## 에이전트 세션 1개"), done.stdout)
    assert.ok(s.end("--pid", "900001").stdout.includes("[종료 예정]  900001"))
  })

  test("명령줄에 한글이 있어도 두 번 읽은 명령이 같고, 달라진 프로세스는 이유를 보이고 뺀다", () => {
    const s = setup()
    const command = "claude --resume 정리"
    let second = command
    // 실제 ps 처럼 글자 환경이 UTF-8 이 아니면 한글을 바꾸고, 날짜 환경이 C 가 아니면 lstart 를 다른 언어로 쓴다
    s.box.builtin("ps", ({ args, env }) => {
      const ctype = env.LC_ALL || env.LC_CTYPE || env.LANG || "C"
      const time = env.LC_ALL || env.LC_TIME || env.LANG || "C"
      const lstart = args.includes("pid=,ppid=,lstart=,command=")
      const shown = (text: string) => (/UTF-8/i.test(ctype) ? text : text.replace(/[^ -~]/g, "?"))
      return { stdout: lstart ? `900001 1 ${time === "C" ? START : "목 12월 24 06:21:49 2026"} ${shown(second)}\n` : `900001 1 01:00 ?? 10 0.0 ${shown(command)}\n` }
    })
    const env = s.box.env({ LANG: "ko_KR.UTF-8", LC_ALL: undefined })
    const survey = () => s.box.run("survey_sessions", ["--process-json-out", s.json], { env })
    assert.equal(survey().code, 0)
    assert.deepEqual(JSON.parse(readFileSync(s.json, "utf8")).processes, [{ pid: 900_001, started: START, command, group: null }])
    assert.ok(s.box.run("end_processes", [s.json, "--pid", "900001"], { env }).stdout.includes(`[종료 예정]  900001  ${command}`))
    second = "postgres"
    assert.ok(survey().stdout.includes(`[목록에서 뺌] PID 900001  조사하는 사이에 명령이 달라졌다  ${command}\n`))
  })

  test("신호 뒤에도 남으면 1 이고, 고르지 않았거나 목록에 없는 값은 2 다", () => {
    const s = setup()
    s.survey()
    for (const args of [[], ["--pid", "77"], ["--group", "9"]]) assert.equal(s.end(...args, "--apply").code, 2, args.join(" "))
    s.box.builtin("kill", () => ({}))
    const done = s.end("--pid", "900001", "--apply")
    assert.equal(done.code, 1)
    assert.ok(done.stdout.includes("신호 보냄 1개, 아직 남음 1개, 같은 명령의 다른 프로세스 0개"), done.stdout)
  })

  test("신호를 보내지 못한 프로세스는 실패로 알리고 나머지를 계속 끝낸다", () => {
    const s = setup()
    s.survey()
    s.box.builtin("kill", ({ args }) => {
      if (args[1] === "900001") return { code: 1, stderr: "not permitted\n" }
      s.set(helpers.slice(1))
      return {}
    })
    const one = s.end("--pid", "900001", "--apply")
    assert.deepEqual([one.code, one.stdout], [1, `## 실행\n[실패]  900001  not permitted  ${SESSION.command}\n`])
    const both = s.end("--pid", "900001", "--pid", "900100", "--apply")
    assert.equal(both.code, 1)
    assert.ok(both.stdout.endsWith(`[종료 신호]  900100  ${HELPER}\n\n신호 보냄 1개, 아직 남음 0개, 같은 명령의 다른 프로세스 9개(조사 뒤 떴거나 고르지 않은 것)\n`), both.stdout)
  })

  test("끝난 프로세스의 PID 를 다른 프로세스가 곧바로 쓰면 아직 남았다고 알리지 않는다", () => {
    const s = setup()
    s.survey()
    s.box.builtin("kill", () => {
      s.set([{ pid: SESSION.pid, day: "25", command: "postgres" }])
      return {}
    })
    const done = s.end("--pid", "900001", "--apply")
    assert.equal(done.code, 0, done.stdout)
    assert.ok(done.stdout.includes("신호 보냄 1개, 아직 남음 0개"), done.stdout)
  })

  test("신호를 보낸 뒤 목록을 읽지 못하면 끝났다고 하지 않고 1 이다", () => {
    const s = setup()
    s.survey()
    s.box.builtin("kill", () => {
      s.set(null)
      return {}
    })
    const done = s.end("--pid", "900001", "--apply")
    assert.equal(done.code, 1)
    assert.ok(done.stdout.endsWith("\n신호 뒤 남은 프로세스를 확인하지 못함\n"), done.stdout + done.stderr)
  })

  test("시작 시각을 읽지 못하면 목록을 쓰지 않는다", () => {
    const s = setup()
    s.set(null)
    assert.equal(s.survey().code, 1)
  })
})
