// 아침 안내 훅(hooks/night-log-morning.ts), 상주 루프 단계(loop/steps/night-log.ts), doctor 줄, 정리 예외를 본다(스펙 REQ7, REQ10).
// 훅에는 Claude Code 가 주는 입력 JSON 을 그대로 준다. 훅과 정리는 테스트 프로세스에서 부르고, git 은 저장소 위치만 답하는 가짜다(tests/helpers/repo-git.ts).

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { main as handoffCleanup } from "../../cleanup/handoff-cleanup.ts"
import { main as orch } from "../../../bin/orch.ts"
import { throughEntry } from "../../../tests/helpers/entry-start.ts"
import { hookOutput } from "../../../hooks/night-log-morning.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { nightDate, readProgress, recordPath, renderRecord, withProgress } from "../../lib/records/night-log.ts"
import { nightLogLines } from "../../doctor/orch-doctor.ts"
import { nightLogTick } from "./night-log.ts"
import { addCandidate } from "../../lib/records/knowledge.ts"

const DAY = 86_400_000

let sandbox: string
let repo: string
let home: string
const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_MACHINE_CONFIG: process.env.ORCH_MACHINE_CONFIG }

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "night-log-hook-")))
  repo = join(sandbox, "repo")
  home = join(sandbox, "home")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(home)
  delete process.env.ORCH_DIR
  process.env.ORCH_MACHINE_CONFIG = join(home, "machine.json")
})
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(sandbox, { recursive: true, force: true })
})

// 훅을 이 프로세스에서 부른다. 홈과 기계 설정은 가짜 홈의 것이다
async function hook(input: Record<string, unknown>, now?: Date): Promise<string> {
  const done = await inProcess(
    () => {
      process.stdout.write(hookOutput(input, now))
      return 0
    },
    { env: { HOME: home, ORCH_MACHINE_CONFIG: join(home, "machine.json"), ORCH_DIR: undefined }, runner: (argv, opts, refuse) => repoGit(refuse)(argv, opts) },
  )
  assert.equal(done.code, 0, done.stderr)
  if (!done.stdout.trim()) return ""
  const out = JSON.parse(done.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
  assert.equal(out.hookSpecificOutput.hookEventName, input.hook_event_name)
  return out.hookSpecificOutput.additionalContext
}

const yesterday = () => nightDate(new Date(Date.now() - DAY))
const today = () => nightDate(new Date())

function writeRecord(date: string, ask: string[] = []) {
  const file = recordPath(repo, date)
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, renderRecord({ date, decided: [{ time: "23:00", text: "결정" }], handled: [], ask: ask.map((text) => ({ time: "02:00", text })) }))
  return file
}

function writeBroken(date: string) {
  const file = recordPath(repo, date)
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, "깨진 기록\n")
  return file
}

describe("아침 안내 훅", () => {
  test("주 checkout 의 세션 시작에 처리할 기록이 있으면 orch night morning 안내를 넣고, 이어 연 같은 세션에도 다시 넣는다", async () => {
    writeRecord(yesterday())
    const start = await hook({ hook_event_name: "SessionStart", source: "startup", cwd: repo, session_id: "s1" })
    assert.match(start, /orch night morning 을 먼저 돌리고 출력 줄의 `다음:` 대로 보고한다/)
    assert.match(start, new RegExp(yesterday()))
    assert.match(await hook({ hook_event_name: "SessionStart", source: "resume", cwd: repo, session_id: "s1" }), /orch night morning/)
  })

  test("입력 안내는 세션 id 와 날짜마다 한 번이고, 다른 세션은 따로 받는다", async () => {
    writeRecord(yesterday())
    assert.match(await hook({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s1" }), /orch night morning/)
    assert.equal(await hook({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s1" }), "")
    assert.match(await hook({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s2" }), /orch night morning/)
    assert.ok(existsSync(join(repo, ".orch", "state", "night-log-hook", "s1")))
  })

  test("세션 시작에서 안내받은 세션은 같은 날 첫 입력에서 다시 안내받지 않는다", async () => {
    writeRecord(yesterday())
    assert.match(await hook({ hook_event_name: "SessionStart", source: "startup", cwd: repo, session_id: "s1" }), /orch night morning/)
    assert.equal(await hook({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s1" }), "")
  })

  test("저녁에 입력을 받은 세션도 06시가 지난 뒤 첫 입력에서 다시 안내받는다", async () => {
    writeRecord(yesterday())
    const marker = join(repo, ".orch", "state", "night-log-hook", "s1")
    mkdirSync(join(marker, ".."), { recursive: true })
    writeFileSync(marker, "")
    // 표시를 어제 날짜(06시 기준)에 남긴 것으로 옮긴다
    const evening = new Date(Date.now() - DAY)
    utimesSync(marker, evening, evening)
    assert.match(await hook({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s1" }), /orch night morning/)
    assert.equal(await hook({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s1" }), "")
  })

  test("git 밖이나 orch 폴더가 없는 저장소에서는 조용히 끝난다", async () => {
    const plain = join(sandbox, "plain")
    mkdirSync(plain)
    assert.equal(await hook({ hook_event_name: "UserPromptSubmit", cwd: plain, session_id: "s1" }), "")
    assert.equal(await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s1" }), "")
    assert.equal(existsSync(join(repo, ".orch")), false)
  })

  test("처리할 기록이 없거나 오늘 날짜의 기록만 있으면 아무것도 넣지 않는다", async () => {
    assert.equal(await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s1" }), "")
    writeRecord(today())
    assert.equal(await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s1" }), "")
    assert.equal(await hook({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s1" }), "")
  })

  test("워크트리에서 도는 worker 세션과 사람 없는 원격 인스턴스에는 아무것도 넣지 않는다", async () => {
    writeRecord(yesterday())
    const tree = join(sandbox, "tree")
    linkedWorktree(repo, tree)
    assert.equal(await hook({ hook_event_name: "SessionStart", cwd: tree, session_id: "s1" }), "")
    assert.equal(await hook({ hook_event_name: "UserPromptSubmit", cwd: tree, session_id: "s1" }), "")
    writeFileSync(join(home, "machine.json"), JSON.stringify({ machine: { unattended: true } }))
    assert.equal(await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s1" }), "")
  })

  test("깨진 기록만 남았으면 경로와 이유를 하루 한 번만 알린다", async () => {
    const file = writeBroken(yesterday())
    const first = await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s1" })
    assert.match(first, /읽지 못한 밤사이 기록이 있다/)
    assert.ok(first.includes(file), first)
    assert.equal(await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s2" }), "")
    assert.equal(await hook({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s3" }), "")
    process.env.ORCH_DIR = join(repo, ".orch")
    assert.equal(readProgress(repo).notifiedOn, today())
  })
})

describe("보드 정리 안내", () => {
  const at = (time: string) => new Date(`2026-12-24T${time}:00+09:00`)
  const prompt = (text: string, session = "s1", now = at("09:00"), cwd = repo) => hook({ hook_event_name: "UserPromptSubmit", cwd, session_id: session, prompt: text }, now)
  const putBoard = () => {
    mkdirSync(join(repo, ".orch", "state"), { recursive: true })
    writeFileSync(join(repo, ".orch", "board.json"), JSON.stringify({ items: [] }))
  }
  const tidied = (date: string, finished = true) => writeFileSync(join(repo, ".orch", "state", "board-tidy.json"), JSON.stringify({ date, finished }))

  test("밤사이 기록이 없어도 그날 첫 사용자 입력에 세션마다 한 번 안내하고, 보드가 없으면 조용하다", async () => {
    assert.equal(await prompt("안녕"), "")
    putBoard()
    assert.equal(await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s1" }, at("09:00")), "")
    assert.match(await prompt("안녕"), /orch board tidy/)
    assert.equal(await prompt("다음 일"), "")
    assert.match(await prompt("안녕", "s2"), /orch board tidy/)
  })

  test("오늘 정리를 끝냈으면 안내하지 않고, 05시 59분은 전날, 06시는 오늘로 본다", async () => {
    putBoard()
    tidied("2026-12-23")
    assert.equal(await prompt("안녕", "s1", at("05:59")), "")
    assert.match(await prompt("안녕", "s1", at("06:00")), /orch board tidy/)
    tidied("2026-12-24")
    assert.equal(await prompt("안녕", "s2"), "")
    tidied("2026-12-24", false)
    assert.match(await prompt("안녕", "s3"), /orch board tidy/, "중간에 멈춘 정리는 다시 안내한다")
  })

  for (const [name, text] of [
    ["Orca 알림", "\n  You have 1 orchestration message. Run `orca orchestration check`."],
    ["여러 건의 Orca 알림", "You have 3 orchestration messages."],
    ["하위 에이전트의 완료 알림", "<task-notification>\n<task-id>a</task-id>"],
    ["머리가 붙은 시스템 알림", "[SYSTEM NOTIFICATION - NOT USER INPUT]\n완료"],
    ["다른 세션의 글이 든 사용자 차례", "Another Claude session sent a message:\n<agent-message>고쳐 주세요</agent-message>"],
    ["로컬 명령의 기록", "<local-command-caveat>Caveat: 아래는 로컬 명령의 기록이다</local-command-caveat>\n<command-name>/reload-plugins</command-name>"],
    ["다른 세션이 보낸 글", '<cross-session-message from="x">안녕</cross-session-message>'],
  ]) {
    test(`${name}이 먼저 와도 안내하지 않고, 그 뒤 첫 사용자 입력에서 안내한다`, async () => {
      putBoard()
      assert.equal(await prompt(text), "")
      assert.equal(existsSync(join(repo, ".orch", "state", "board-tidy-hook")), false)
      assert.match(await prompt("안녕"), /orch board tidy/)
    })
  }

  test("사용자가 붙여 넣은 글과 알림 문구를 인용한 글은 사용자 입력이다", async () => {
    putBoard()
    assert.match(await prompt('<pasted_content id="1">You have 1 orchestration message</pasted_content>'), /orch board tidy/)
    assert.match(await prompt("왜 You have 1 orchestration message 가 떠?", "s2"), /orch board tidy/)
  })

  test("사람 없는 원격 인스턴스는 자동 입력에서도 안내하고, 워크트리의 worker 에게는 안내하지 않는다", async () => {
    putBoard()
    const tree = join(sandbox, "tree")
    linkedWorktree(repo, tree)
    assert.equal(await prompt("안녕", "s1", at("09:00"), tree), "")
    writeFileSync(join(home, "machine.json"), JSON.stringify({ machine: { unattended: true } }))
    assert.match(await prompt("You have 1 orchestration message."), /orch board tidy/)
  })

  test("보드 정리 기록이 깨져도 밤사이 기록 안내는 나온다", async () => {
    putBoard()
    writeFileSync(join(repo, ".orch", "state", "board-tidy.json"), "{")
    writeRecord(yesterday())
    const text = await hook({ hook_event_name: "UserPromptSubmit", cwd: repo, session_id: "s1", prompt: "안녕" })
    assert.match(text, /orch night morning/)
    assert.doesNotMatch(text, /orch board tidy/)
  })
})

describe("상주 루프 알림", () => {
  test("처리할 기록이 있으면 주 Run 에 NIGHT-LOG 를 날짜마다 한 번 보낸다", () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    const sent: Array<{ run: string; text: string }> = []
    const send = (run: string, text: string) => {
      sent.push({ run, text })
      return { ok: true as const }
    }
    assert.deepEqual(nightLogTick(repo, "R", new Date(), send), { sent: false })
    writeRecord(yesterday(), ["질문"])
    assert.deepEqual(nightLogTick(repo, "R", new Date(), send), { sent: true })
    assert.deepEqual(nightLogTick(repo, "R", new Date(), send), { sent: false })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].run, "R")
    assert.match(sent[0].text, /orch night morning/)
    assert.equal(readProgress(repo).loopNotifiedOn, today())
    assert.deepEqual(nightLogTick(repo, "R", new Date(Date.now() + DAY), send), { sent: true })
  })

  test("전송이 30초를 넘겨도 다른 실행이 잠금을 넘겨받지 못해 같은 알림이 두 번 나가지 않는다", () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    writeRecord(yesterday())
    let sent = 0
    const send = () => {
      sent++
      if (sent > 1) return { ok: true as const }
      // 전송이 170초 걸린 것처럼 잠금의 시각을 되돌리고, 그사이 다른 실행이 같은 알림을 보내려 한다
      const old = new Date(Date.now() - 170_000)
      utimesSync(join(repo, ".orch", "state", "night-log.json.lock"), old, old)
      assert.throws(() => withProgress(repo, () => assert.fail("전송 중인 잠금을 넘겨받았다"), 0), /잡지 못했다/)
      return { ok: true as const }
    }
    assert.deepEqual(nightLogTick(repo, "R", new Date(), send), { sent: true })
    assert.equal(sent, 1)
  })

  test("일하는 사이 다른 실행이 잠금을 넘겨받았으면 그 실행의 진행 표시를 덮어쓰지 않는다", () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    withProgress(repo, (io) => io.write({ ...io.read(), notifiedOn: "2026-01-01" }))
    assert.throws(
      () =>
        withProgress(repo, (io) => {
          const seen = io.read()
          writeFileSync(join(repo, ".orch", "state", "night-log.json.lock"), "1-other")
          io.write({ ...seen, notifiedOn: "2026-12-24" })
        }),
      /다른 실행이 잠금을 넘겨받아/,
    )
    assert.equal(readProgress(repo).notifiedOn, "2026-01-01")
  })

  test("보내지 못하면 날짜를 적지 않아 다음 틱이 다시 보낸다", () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    writeRecord(yesterday())
    const failed = nightLogTick(repo, "R", new Date(), () => ({ ok: false as const, error: "보내기 실패" }))
    assert.deepEqual(failed, { sent: false, error: "보내기 실패" })
    assert.equal(readProgress(repo).loopNotifiedOn, null)
  })

  test("사람 없는 원격 인스턴스에서는 보내지 않는다", () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    writeFileSync(join(home, "machine.json"), JSON.stringify({ machine: { unattended: true } }))
    writeRecord(yesterday())
    assert.deepEqual(
      nightLogTick(repo, "R", new Date(), () => {
        throw new Error("보내면 안 된다")
      }),
      { sent: false },
    )
  })
})

describe("doctor 줄", () => {
  test("처리할 기록은 NIGHT-LOG, 깨진 기록은 NIGHT-BROKEN 으로 내고 사람 없는 원격 인스턴스는 내지 않는다", () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    assert.deepEqual(nightLogLines(repo), [])
    writeRecord(yesterday())
    const broken = writeBroken(nightDate(new Date(Date.now() - 2 * DAY)))
    const lines = nightLogLines(repo)
    assert.equal(lines[0], `NIGHT-LOG ${yesterday()}`)
    // orch 실행기가 PATH 에 없으면(CI) 진입점 경로로 쓴다
    assert.match(lines[1], /^  \S.* night morning$/)
    assert.ok(
      lines.some((l) => l.startsWith(`NIGHT-BROKEN ${broken} `)),
      lines.join("\n"),
    )
    writeFileSync(join(home, "machine.json"), JSON.stringify({ machine: { unattended: true } }))
    assert.deepEqual(nightLogLines(repo), [])
  })
})

describe("지식 묶음 할 일", () => {
  function addKnowledge() {
    addCandidate(repo, { layer: "team", topic: "배포 절차", fact: "사실", source: "실측 2026-12-12, 가짜 명령", kind: "새 사실", from: "코디네이터" })
  }

  test("밤사이 기록이 없어도 묶을 지식 후보가 있으면 훅이 세션 시작에 orch night morning 을 안내한다", async () => {
    assert.equal(await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s1" }), "")
    addKnowledge()
    const text = await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s1" })
    assert.match(text, /아침 지식 묶음 할 일이 있다\. orch night morning/)
    assert.doesNotMatch(text, /밤사이 기록이 있다/)
  })

  test("보류 후보만 있으면 훅도 루프도 doctor 도 알리지 않는다", async () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    addCandidate(repo, { layer: "team", topic: "출처 없음", fact: "사실", source: "", kind: "새 사실", from: "코디네이터" })
    assert.equal(await hook({ hook_event_name: "SessionStart", cwd: repo, session_id: "s1" }), "")
    assert.deepEqual(
      nightLogTick(repo, "R", new Date(), () => assert.fail("보내면 안 된다")),
      { sent: false },
    )
    assert.deepEqual(nightLogLines(repo), [])
  })

  test("상주 루프는 지식 묶음 할 일만 있어도 날짜마다 한 번 알리고, doctor 는 NIGHT-LOG 지식묶음 줄을 낸다", () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    addKnowledge()
    const sent: string[] = []
    const send = (_run: string, text: string) => {
      sent.push(text)
      return { ok: true as const }
    }
    assert.deepEqual(nightLogTick(repo, "R", new Date(), send), { sent: true })
    assert.deepEqual(nightLogTick(repo, "R", new Date(), send), { sent: false })
    assert.match(sent[0], /^아침 지식 묶음 할 일이 있다/)
    const lines = nightLogLines(repo)
    assert.equal(lines[0], "NIGHT-LOG 지식묶음")
    assert.match(lines[1], /night morning$/)
  })
})

describe("정리", () => {
  test("orch cleanup handoff 는 기한이 지난 다른 폴더는 옮겨도 night-log 폴더의 기록은 후보로 내지 않는다", async () => {
    const file = writeRecord(nightDate(new Date(Date.now() - 30 * DAY)))
    const other = join(repo, ".orch", "other")
    mkdirSync(other)
    writeFileSync(join(other, "a.md"), "x")
    const old = new Date(Date.now() - 30 * DAY)
    for (const target of [file, join(repo, ".orch", "night-log"), join(other, "a.md"), other]) utimesSync(target, old, old)
    const done = await inProcess(() => handoffCleanup(["--repo", repo, "--apply", "--folder-days", "0"]), {
      cwd: repo,
      env: { HOME: home, ORCH_TRASH_ROOT: join(sandbox, "trash"), ORCH_DIR: undefined },
      // 워크트리는 주 checkout 하나뿐이다
      runner: (argv, opts, refuse) =>
        argv.includes("worktree") && argv.includes("list") ? { code: 0, stdout: `worktree ${repo}\nbranch refs/heads/main\n\n`, stderr: "", timedOut: false } : repoGit(refuse)(argv, opts),
    })
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(done.spawned, [])
    assert.match(done.stdout, /옮김 \.orch\/other/)
    assert.ok(!done.stdout.includes(".orch/night-log"), done.stdout)
    assert.ok(existsSync(file))
  })

  test("진입점은 orch cleanup handoff 를 handoff-cleanup.ts 에 같은 인자로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["cleanup", "handoff", "--repo", repo, "--apply", "--folder-days", "0"], start), repo)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["cleanup/handoff-cleanup.ts", ["--repo", repo, "--apply", "--folder-days", "0"]]],
    )
  })
})
