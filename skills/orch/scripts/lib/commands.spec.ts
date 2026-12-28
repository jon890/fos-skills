// 명령 표(lib/commands.ts)가 새 꼴과 옛 꼴을 같은 스크립트와 인자로 푸는지 본다. 스크립트를 실행하지 않는다.

import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { COMMANDS, GROUPS, form, groupHelp, hasRequestJsonArgs, helpText, isGroup, orchWord, resolveLegacy, resolveNew, scriptIn, scriptPath, SCRIPTS_DIR, type Command } from "./commands.ts"

const SCRIPTS = fileURLToPath(new URL("..", import.meta.url))

test("요청 도움말은 연동 전송에서 Run 을 생략할 수 있다고 표시한다", () => {
  const sendLine = helpText("request")
    .split("\n")
    .find((line) => line.includes("orch request send "))
  assert.match(sendLine ?? "", /--delivery-id <ID> --repo <원본> \[--run <Run>\] --json/)
})

function argvOf(c: Command, extra: string[] = []): string[] {
  return [c.group, ...(c.verb ? c.verb.split(" ") : []), ...extra]
}

function ok(argv: string[]): { command: Command; args: string[] } {
  const r = resolveNew(argv)
  assert.ok(!("error" in r), `${argv.join(" ")}: ${"error" in r ? r.error : ""}`)
  return r as { command: Command; args: string[] }
}

function fails(argv: string[]): string {
  const r = resolveNew(argv)
  assert.ok("error" in r, `${argv.join(" ")} 는 거부해야 한다`)
  return (r as { error: string }).error
}

function missingContext(command: Command, source: string): string[] {
  if (command.passthrough) return []
  const names = ["repo", "run", "specs-dir", "loop-repo"] as const
  return names.filter((name) => !command.context.includes(name) && new RegExp(`(?<![\\w-])['"]?${name}['"]?: \\{ type: (['"])string\\1`).test(source)).map((name) => `${form(command)} ${name}`)
}

describe("표의 행", () => {
  test("보드 자동 진행 확인 명령은 전용 스크립트로 푼다", () => {
    assert.equal(ok(["board", "auto-check", "a"]).command.script, "board/auto-check.ts")
  })
  test("거절 확인은 승인 스크립트로 연결하고 호출 Run을 자동 주입하지 않는다", () => {
    const result = ok(["board", "approval", "decline-check", "post-1", "--version", "1", "--message-id", "msg_1"])
    assert.equal(result.command.script, "board/board-approval.ts")
    assert.deepEqual(result.command.context, ["repo"])
    assert.deepEqual(result.args, ["decline-check", "post-1", "--version", "1", "--message-id", "msg_1"])
    assert.match(result.command.usage, /--version .*--message-id/)
  })
  test("보드 사건 조회는 전용 스크립트로 풀고 저장소와 Run 을 채운다", () => {
    const result = ok(["board", "events", "--json"])
    assert.equal(result.command.script, "board/board-events.ts")
    assert.deepEqual(result.command.context, ["repo", "run"])
    assert.deepEqual(result.args, ["--json"])
  })
  test("실행하는 명령에는 스크립트가 있다", () => {
    for (const c of COMMANDS) {
      assert.ok(c.retired || existsSync(join(SCRIPTS, c.script)), `${form(c)} → ${c.script}`)
    }
  })

  test("스크립트가 받는 문맥 인자는 문맥 칸에 있다. 일부러 뺀 것은 이유가 있다", () => {
    // 일부러 채우지 않는 문맥. 설계 「문맥 칸」 표와 스펙 DECISION23 이 정한다
    const omitted: Record<string, string> = {
      "orch board approval list run": "기록의 run 을 쓴다",
      "orch board approval cancel run": "기록의 run 을 쓴다",
      "orch board approval check run": "기록의 run 을 쓴다",
      "orch board approval decline-check run": "실제 호출 Run을 쓴다",
      "orch wait ack-lost loop-repo": "끊긴 worker 의 처리 기록만 쓴다. 루프를 보지 않는다",
      "orch loop stop specs-dir": "멈출 때는 지시서 폴더를 쓰지 않는다",
      "orch loop status run": "루프에 등록된 Run 을 모두 본다",
      "orch loop status specs-dir": "상태 조회는 지시서 폴더를 쓰지 않는다",
      "orch loop stalled run": "스펙 DECISION23. 등록된 Run 을 모두 본다",
      "orch worker ask run": "worker 터미널은 Run 에 묶이지 않는다. check 결과에서 Run 을 읽는다",
      "orch worker check repo": "워크트리를 위치 인자로 받아 저장소를 따로 쓰지 않는다",
      "orch worker continue run": "띄우기 기록의 Run 을 쓴다. 문맥의 지금 Run 으로 채우면 다른 Run 의 worker 에 후속 Task 를 잘못 붙인다",
      "orch worker resume run": "옛 dispatch 의 runId 를 쓴다. 문맥의 지금 Run 으로 채우면 다른 Run 의 worker 를 잘못 잇는다",
      "orch spec common-check repo": "인자가 없으면 등록된 저장소를 모두 본다. 작업 폴더로 채우면 그 저장소만 본다",
      "orch doctor run": "스펙 DECISION23. 스킬 첫 점검이 Run 별 점검을 하지 않는다",
      "orch night add run": "밤사이 기록은 Run 에 묶이지 않는다. --run 은 morning 의 카드만 쓴다",
      "orch night check run": "꼴 검사는 Run 을 쓰지 않는다. --run 은 morning 의 카드만 쓴다",
      "orch night brief run": "보고서만 다시 그려 Run 을 쓰지 않는다. --run 은 morning 의 카드만 쓴다",
      "orch knowledge add run": "후보 적기는 Run 에 묶이지 않는다. --run 은 send 의 요청만 쓴다",
      "orch knowledge list run": "후보 목록은 Run 을 쓰지 않는다. --run 은 send 의 요청만 쓴다",
      "orch knowledge set run": "상태 고치기는 Run 을 쓰지 않는다. --run 은 send 의 요청만 쓴다",
      "orch knowledge bundle run": "묶음 단계는 카드를 올리지 않아 Run 을 쓰지 않는다. --run 은 send 의 요청만 쓴다",
      "orch knowledge moved run": "지식 파일 옮김 표시는 Run 에 묶이지 않는다. --run 은 send 의 요청만 쓴다",
      "orch knowledge harvest run": "옮기지 않은 지식 파일 조회는 Run 을 쓰지 않는다. --run 은 send 의 요청만 쓴다",
      "orch knowledge search run": "공개 지식 검색은 Run 을 쓰지 않는다. --run 은 send 의 요청만 쓴다",
      "orch knowledge public run": "공개 원고 확인과 고치기는 카드를 올리지 않아 Run 을 쓰지 않는다. --run 은 send 의 요청만 쓴다",
      "orch fragments sync repo": "공통 조각은 주 checkout 대신 현재 워크트리의 파일을 비교하고 반영한다",
      "orch status run": "스펙 DECISION22. 주지 않으면 루프에 등록된 Run 을 모두 요약한다",
      "orch request get repo": "조회할 원본 또는 대상 저장소를 명시한다",
      "orch request receiver repo": "송신 저장소를 인자로 명시한다",
      "orch request receiver run": "요청을 보내기 전 조회라 현재 Run 을 찾지 않는다",
      "orch request get run": "송신 쪽 조회는 최초 송신 Run 을 명시한다",
      "orch request propose-scope repo": "제안에는 원본 저장소를 명시한다",
      "orch request propose-scope run": "제안에는 최초 송신 Run 을 명시한다",
      "orch request answer-scope repo": "답할 대상 저장소를 명시한다",
      "orch request answer-scope run": "호출자 신원은 실제 Run 을 읽는다",
      "orch request mark-scope-applied repo": "범위를 반영한 대상 저장소를 명시한다",
      "orch request mark-scope-applied run": "호출자 신원은 실제 Run 을 읽는다",
      "orch pr reply repo": "--repo 는 저장소 폴더가 아니라 <owner>/<repo> 다. 주지 않으면 작업 폴더의 origin 을 쓴다",
    }
    const missing: string[] = []
    for (const c of COMMANDS) {
      if (c.retired && !existsSync(join(SCRIPTS, c.script))) continue
      const src = readFileSync(join(SCRIPTS, c.script), "utf8")
      missing.push(...missingContext(c, src).filter((key) => !(key in omitted)))
    }
    assert.deepEqual(missing, [])
  })

  test("큰따옴표로 정의된 저장소 인자를 명령 표에서 빼면 누락을 알린다", () => {
    const { command } = ok(["status"])
    const source = readFileSync(join(SCRIPTS, command.script), "utf8")
    assert.ok(!missingContext(command, source).includes("orch status repo"))
    const withoutRepo = { ...command, context: command.context.filter((name) => name !== "repo") }
    assert.ok(missingContext(withoutRepo, source).includes("orch status repo"))
  })

  test("orch status 는 orch-status.ts 로 풀리고 Run 을 문맥으로 채우지 않는다", () => {
    const r = resolveNew(["status", "--run", "R"])
    assert.ok(!("error" in r))
    if ("error" in r) return
    assert.equal(r.command.script, "status/orch-status.ts")
    assert.deepEqual(r.command.context, ["repo"])
    assert.deepEqual(r.args, ["--run", "R"])
  })

  test("묶음 이름은 옛 스크립트 이름과 겹치지 않는다", () => {
    // 명령 표의 스크립트(묶음 폴더 아래)와 scripts 바로 아래의 Python 진입점 이름이다
    const scripts = [
      ...COMMANDS.map((c) => basename(c.script, ".ts")),
      ...readdirSync(SCRIPTS)
        .filter((f) => f.endsWith(".py"))
        .map((f) => f.slice(0, -3)),
    ]
    for (const g of GROUPS) assert.ok(!scripts.includes(g), g)
  })

  test("새 꼴은 한 행으로만 풀린다", () => {
    const forms = COMMANDS.map(form)
    assert.equal(new Set(forms).size, forms.length)
    for (const c of COMMANDS) assert.equal(ok(argvOf(c, c.positional?.required ? ["v"] : [])).command, c, form(c))
  })

  test("옛 이름과 모드 플래그가 같은 행을 가리키고 같은 인자로 돈다", () => {
    for (const c of COMMANDS) {
      if (!c.legacy) continue
      const positional = c.positional ? ["value-1"] : []
      const { args } = ok(argvOf(c, [...positional, "--x", "y"]))
      // 옛 꼴은 같은 인자를 그대로 받는다. 새 꼴이 만든 인자로 옛 꼴을 부르면 같은 행의 안내가 나와야 한다
      const legacy = resolveLegacy(c.legacy.name, args)
      assert.ok(legacy, form(c))
      assert.equal(legacy.command, c, `${c.legacy.name} ${args.join(" ")} → ${legacy.hint}`)
      assert.equal(legacy.hint, form(c))
    }
  })

  test("옛 이름은 .ts 를 붙여도 같고, 표에 없는 이름은 안내가 없다", () => {
    assert.equal(resolveLegacy("wait-important.ts", ["--run", "r"])?.hint, "orch wait")
    assert.equal(resolveLegacy("orch-loop", ["--start", "--repo", "x"])?.hint, "orch loop start")
    assert.equal(resolveLegacy("orch-loop", ["--tick"]), null)
    assert.equal(resolveLegacy("ts_shim", []), null)
  })

  test("isGroup 은 묶음만 참이다", () => {
    assert.ok(isGroup("wait"))
    assert.ok(!isGroup("wait-important"))
    assert.ok(!isGroup(undefined))
  })
})

describe("인자 바꾸기", () => {
  test("보드 수정 명령은 동작 이름과 repo 문맥을 같은 스크립트에 넘긴다", () => {
    for (const verb of ["set", "step", "add-step", "show", "get", "list", "del", "clear-done"]) {
      const result = ok(["board", verb, "x"])
      assert.equal(result.command.script, "board/board-edit.ts")
      assert.deepEqual(result.command.context, ["repo"])
      assert.deepEqual(result.args, [verb, "x"])
    }
  })
  test("동작이 모드 플래그와 위치 인자로 바뀐다", () => {
    assert.deepEqual(ok(["loop", "start"]).args, ["--start"])
    assert.deepEqual(ok(["loop", "run", "--once"]).args, ["--foreground", "--once"])
    assert.deepEqual(ok(["wait", "ack-lost", "d1", "d2", "--run", "R"]).args, ["--ack-lost", "d1", "--ack-lost", "d2", "--run", "R"])
    assert.deepEqual(ok(["worker", "screen", "t1"]).args, ["--state", "--terminal", "t1"])
    assert.deepEqual(ok(["worker", "check", "w", "--spec", "s"]).args, ["--check", "w", "--spec", "s"])
    assert.deepEqual(ok(["worker", "worktree", "/r", "--name", "n"]).args, ["--repo", "/r", "--name", "n"])
    assert.deepEqual(ok(["queue", "reserve", "prune"]).args, ["--prune"])
    assert.deepEqual(ok(["queue", "reserve", "--module", "m"]).args, ["--module", "m"])
    assert.deepEqual(ok(["study", "add", "--slug", "s"]).args, ["add", "--slug", "s"])
    assert.deepEqual(ok(["paths", "specs"]).args, ["specs"])
    assert.deepEqual(ok(["wait", "--ack", "d1"]).args, ["--ack", "d1"])
    assert.deepEqual(ok(["slot", "heavy", "--", "make", "--x"]).args, ["--", "make", "--x"])
  })

  test("필수 위치 인자가 없으면 사용법 오류다. 옵션으로 직접 준 것은 받는다", () => {
    // dispatch 없는 ack-lost 가 --ack-lost 없이 일반 대기를 시작하지 않게 한다
    assert.match(fails(["wait", "ack-lost"]), /dispatch/)
    assert.match(fails(["wait", "ack-lost", "--run", "R"]), /dispatch/)
    fails(["worker", "screen"])
    fails(["worker", "check", "--spec", "s"])
    assert.deepEqual(ok(["wait", "ack-lost", "d1", "--run", "R"]).args, ["--ack-lost", "d1", "--run", "R"])
    assert.deepEqual(ok(["worker", "screen", "--terminal", "t1"]).args, ["--state", "--terminal", "t1"])
    // 저장소는 선택이다
    assert.deepEqual(ok(["worker", "worktree", "--name", "n"]).args, ["--name", "n"])
  })

  test("`--` 뒤는 위치 인자로 바꾸지 않는다", () => {
    assert.deepEqual(ok(["worker", "worktree", "--", "x"]).args, ["--", "x"])
    // 필수 위치 인자는 `--` 뒤의 낱말로 채워지지 않는다
    fails(["wait", "ack-lost", "--", "x"])
  })
})

describe("금지 플래그", () => {
  test("동작으로 바뀐 옛 모드 플래그는 새 꼴에서 받지 않는다", () => {
    for (const argv of [
      ["loop", "--start"],
      ["loop", "status", "--stop"],
      ["loop", "start", "--tick"],
      ["worker", "nudge", "--state"],
      ["wait", "--ack-lost", "d"],
      ["queue", "reserve", "--prune"],
    ]) {
      assert.match(fails(argv), /받지 않는다|동작/, argv.join(" "))
    }
  })

  test("줄여 쓴 금지 플래그도 거부하고, 옵션과 같은 이름은 통과한다", () => {
    fails(["wait", "--ack-l", "d"])
    fails(["worker", "nudge", "--sta"])
    ok(["wait", "--ack", "d1"])
    ok(["wait", "--ack=d1"])
    ok(["wait", "ack-lost", "d1"])
    ok(["worker", "screen", "t1"])
    ok(["worker", "check", "w", "--spec", "s"])
    ok(["queue", "reserve", "prune"])
  })

  test("`--` 뒤의 금지 플래그는 다른 명령의 것이라 보지 않는다", () => {
    ok(["slot", "heavy", "--", "x", "--start"])
  })

  test("모르는 동작과 동작 없는 묶음은 쓸 수 있는 동작을 알린다", () => {
    assert.match(fails(["loop"]), /쓸 수 있는 동작: .*start/)
    assert.match(fails(["loop", "nope"]), /모르는 동작이다: nope/)
  })

  test("아는 명령의 인자 오류는 그 명령의 사용법만 함께 돌려준다", () => {
    const missing = resolveNew(["worker", "screen"])
    assert.ok("error" in missing)
    if (!("error" in missing)) return
    assert.equal(missing.usage, "orch worker screen <터미널>")
    assert.match(missing.error, /터미널/)
    assert.doesNotMatch(missing.error, /orch worker launch/)
    const unknown = resolveNew(["worker", "nope"])
    assert.ok("error" in unknown)
    if (!("error" in unknown)) return
    assert.equal(unknown.usage, undefined)
  })
})

test("scriptIn 은 옛 이름과 파일 이름을 그 폴더의 묶음 폴더 경로로 푼다", () => {
  assert.equal(scriptIn(SCRIPTS, "wait-important"), join(SCRIPTS, "wait", "wait-important.ts"))
  assert.equal(scriptIn(SCRIPTS, "wait-important.ts"), join(SCRIPTS, "wait", "wait-important.ts"))
  // 옛 이름이 없는 행도 파일 이름으로 푼다
  assert.equal(scriptIn(SCRIPTS, "orch-status"), join(SCRIPTS, "status", "orch-status.ts"))
  assert.equal(scriptIn(SCRIPTS, "nope"), null)
})

test("scriptIn 은 묶음 폴더에 없으면 폴더 바로 아래 같은 이름을 본다(폴더 이동 전 배치)", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-flat-"))
  try {
    writeFileSync(join(dir, "merge_queue.ts"), "")
    assert.equal(scriptIn(dir, "merge_queue"), join(dir, "merge_queue.ts"))
    assert.equal(scriptIn(dir, "finish-pr"), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("scriptPath 는 모든 행의 스크립트를 이 번들의 묶음 폴더 아래 있는 파일로 푼다", () => {
  assert.equal(SCRIPTS_DIR, SCRIPTS.replace(/\/$/, ""))
  for (const c of COMMANDS) {
    if (c.retired && !existsSync(join(SCRIPTS, c.script))) continue
    const file = scriptPath(basename(c.script))
    assert.ok(existsSync(file), file)
    assert.equal(basename(dirname(file)), c.group, form(c))
    if (c.legacy) assert.equal(scriptPath(c.legacy.name), file)
  }
  assert.throws(() => scriptPath("nope"), /명령 표에 없는 스크립트다: nope/)
})

test("orchWord 는 PATH 의 첫 orch 가 표지 있는 실행기면 orch, 아니면 진입점 경로다", () => {
  const tmp = mkdtempSync(join(tmpdir(), "orch-word-"))
  try {
    const entry = fileURLToPath(new URL("../../bin/orch.ts", import.meta.url))
    const marked = join(tmp, "marked")
    const other = join(tmp, "other")
    for (const [dir, body] of [
      [marked, "#!/usr/bin/env node\n// fos-skills orch launcher\n"],
      [other, "#!/bin/sh\n"],
    ]) {
      mkdirSync(dir)
      writeFileSync(join(dir, "orch"), body)
      chmodSync(join(dir, "orch"), 0o755)
    }
    assert.equal(orchWord([marked, "/usr/bin"].join(delimiter)), "orch")
    // 앞에 다른 orch 가 있으면 그것이 불리므로 실행기가 아니다
    assert.equal(orchWord([other, marked].join(delimiter)), entry)
    assert.equal(orchWord([join(tmp, "none"), "/usr/bin"].join(delimiter)), entry)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("승인 대기는 add/list/cancel/check 만 명령으로 노출한다", () => {
  const result = ok(["board", "approval", "add", "demo"])
  assert.equal(result.command.script, "board/board-approval.ts")
  assert.deepEqual(result.args, ["add", "demo"])
  assert.ok(!COMMANDS.some((c) => c.group === "board" && /approve|revise/.test(c.verb ?? "")))
  assert.match(helpText("queue", "reserve"), /reserve --module/)
  assert.match(helpText("queue", "reserve"), /reserve prune/)
  assert.doesNotMatch(helpText("board", "approval"), /board sync/)
})

describe("요청 연동 호출 판정", () => {
  test("--no-knowledge 의 이유가 --json 처럼 보여도 연동 호출로 보지 않고, 진짜 --json 은 연동 호출이다", () => {
    assert.equal(hasRequestJsonArgs(["done", "R1", "--no-knowledge", "--json 출력만 바꿨다"]), false)
    assert.equal(hasRequestJsonArgs(["done", "R1", "--no-knowledge", "이유", "--json"]), true)
  })
})

test("묶음과 두 낱말 동작의 앞 낱말 뒤 --help 만 묶음 도움말로 본다", () => {
  assert.deepEqual(groupHelp(["spec", "--help"]), { prefix: null })
  assert.deepEqual(groupHelp(["spec", "-h"]), { prefix: null })
  assert.deepEqual(groupHelp(["board", "approval", "--help"]), { prefix: "approval" })
  assert.equal(groupHelp(["spec", "lint", "--help"]), null)
  assert.equal(groupHelp(["spec", "nope", "--help"]), null)
  assert.equal(groupHelp(["nope", "--help"]), null)
})

test("없어진 명령은 도움말에 폐기됨으로 표시하고 옛 옵션을 보여 주지 않는다", () => {
  const lines = helpText().split("\n")
  for (const command of COMMANDS.filter((c) => c.retired)) assert.ok(lines.includes(`  ${form(command)} (폐기됨)`), form(command))
  assert.doesNotMatch(helpText(), /--loop-repo|orch worker nudge --terminal/)
  assert.match(helpText("worker"), /^ {2}orch worker nudge \(폐기됨\)$/m)
  // 지금 있는 명령은 사용법을 그대로 낸다
  for (const command of COMMANDS.filter((c) => !c.retired)) assert.ok(lines.includes(`  ${command.usage}`), command.usage)
})

test("모르는 동작의 안내는 없어진 동작을 쓸 수 있다고 하지 않는다", () => {
  const unknown = resolveNew(["worker", "nope"])
  assert.ok("error" in unknown)
  assert.match(unknown.error, /쓸 수 있는 동작: .*screen/)
  assert.doesNotMatch(unknown.error, /nudge/)
})
