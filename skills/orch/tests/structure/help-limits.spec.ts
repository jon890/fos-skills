// 도움말이 다시 늘거나 옵션을 빠뜨리지 않는지 본다. 도움말 원본은 scripts/lib/help/ 다.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { OPTIONS as HANDOFF_OPTIONS } from "../../scripts/cleanup/handoff-cleanup.ts"
import { OPTIONS as WORKTREE_OPTIONS } from "../../scripts/cleanup/remove-worktree.ts"
import { SWEEP_OPTIONS } from "../../scripts/cleanup/steps/cli.ts"
import { FINISH_OPTIONS } from "../../scripts/core/finish-options.ts"
import { QUEUE_VALUE_OPTIONS } from "../../scripts/core/queue-options.ts"
import { COMMANDS, GROUPS } from "../../scripts/lib/commands.ts"
import { renderHelp, usageLine } from "../../scripts/lib/help/format.ts"
import type { HelpDoc } from "../../scripts/lib/help/format.ts"
import { GROUP_GUIDE, HELP, UNMIGRATED_GROUPS } from "../../scripts/lib/help/index.ts"

const LIMIT = 1000
// 상한을 넘겨야 하는 명령과 이유
const EXCEPTIONS: Record<string, { limit: number; reason: string }> = {
  "queue run": {
    limit: 2000,
    reason: "머지 큐 옵션이 서른 개가 넘고 queue merge 와 queue gate 도 이 목록을 가리킨다",
  },
}
// 옮기지 않은 묶음의 처음 목록이다. 여기에 더하지 않는다. 새 묶음은 lib/help 에 글을 둔다
const FIRST_UNMIGRATED = [
  "wait",
  "loop",
  "question",
  "worker",
  "queue",
  "board",
  "config",
  "init",
  "dashboard",
  "relay",
  "request",
  "feedback",
  "followup",
  "study",
  "night",
  "knowledge",
  "test-times",
  "distribute",
  "spec",
  "fragments",
  "doctor",
  "paths",
  "status",
  "session",
  "ci",
  "pr",
  "worktree",
  "slot",
]
// parseArgs 옵션 표에서 도움말이 빼도 되는 것
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "../../scripts")

// 옵션 표를 내보내지 않는 스크립트는 파서 원문에서 읽는다. 새 옵션을 파서에 더하면 도움말 검사가 함께 걸린다
function source(file: string): string {
  return readFileSync(join(SCRIPTS, file), "utf8")
}

const matched = (file: string, pattern: RegExp) => [...source(file).matchAll(pattern)].map((m) => m[1])
// parseArgs 의 `이름: { type:` 항목. help 는 검사에서 빠진다
const parsed = (file: string) => [...matched(file, /"?\b([a-z][a-z-]*)"?: \{ type:/g), ...(source(file).includes("...MAIN_GUARD_OPTIONS") ? ["not-main"] : [])]
const flags = (options: string[]) => Object.fromEntries(options.map((name) => [name.replace(/^--/, ""), true]))
// --repo 는 머지 큐 옵션이라 queue run 도움말이 설명한다
const MERGE_OWN = matched("queue/merge-with-finish.ts", /(?:name|arg) === "(--[a-z-]+)"/g).filter((name) => name !== "--repo")
const RUN_OWN = [...QUEUE_VALUE_OPTIONS, "--declined-bot", ...matched("queue/steps/options.ts", /arg === "(--[a-z-]+)"/g).filter((name) => !["--help", "--max-wait", "--wait"].includes(name))]

// board-edit 는 동작들이 옵션 표 하나를 함께 쓴다. 동작마다 받는 것을 적고, 아래 테스트가 합이 파서의 표와 같은지 본다
const EDIT = ["repo", "board", "not-main"]
const BOARD_EDIT: Record<string, string[]> = {
  set: ["title", "reason", "priority", "feature", "task", "task-ref", ...EDIT],
  step: ["on", "only-then", "no-alert", ...EDIT],
  "add-step": ["on", "only-then", "no-alert", ...EDIT],
  show: ["json", ...EDIT],
  del: ["force", "done", ...EDIT],
  "clear-done": ["all", ...EDIT],
  undo: EDIT,
  mark: ["undo", ...EDIT],
  "worker-dismiss": EDIT,
  "pr-row": ["row-id", "progress", "wait", "assign", "detach", "move", "merged", "drop", ...EDIT],
  ignore: EDIT,
  check: ["command", "expect", "pr", "clear", ...EDIT],
  get: ["json", ...EDIT],
  list: ["status", "json", ...EDIT],
}
const APPROVAL: Record<string, string[]> = {
  add: [
    "title",
    "kind",
    "preview",
    "body",
    "item",
    "step",
    "then",
    "then-run",
    "link",
    "target",
    "change",
    "rollback",
    "command",
    "keep-open",
    "keep-broken",
    "replace",
    "replace-kind",
    "run",
    "repo",
    "full",
    "not-main",
  ],
  list: ["full", "repo"],
  cancel: ["reason", "repo", "not-main"],
  check: ["version", "peek", "repo", "not-main"],
  "decline-check": ["version", "message-id", "finish", "step-text", "close-item", "item-fingerprint", "repo"],
}
// 상주 루프만 넘기는 옵션은 board sync 도움말에 적지 않는다
const SYNC_INTERNAL = ["worker-ends", "worker-revivals", "worker-steps", "open-prs", "completed-reviews", "completed-items"]
const BOARD_OPTIONS: Record<string, object> = {
  ...Object.fromEntries(Object.entries(BOARD_EDIT).map(([verb, names]) => [`board ${verb}`, flags(names)])),
  ...Object.fromEntries(Object.entries(APPROVAL).map(([verb, names]) => [`board approval ${verb}`, flags(names)])),
  "board answer": flags(parsed("board/board-answer.ts")),
  "board claim": flags(parsed("board/board-claim.ts")),
  "board unclaim": flags(parsed("board/board-claim.ts").filter((name) => name !== "check")),
  "board issue": flags(parsed("board/board-issue.ts")),
  "board handoff": flags(parsed("board/board-handoff.ts")),
  "board sync": flags(parsed("board/board-sync.ts").filter((name) => !SYNC_INTERNAL.includes(name))),
  "board refresh": flags(parsed("board/board-refresh.ts")),
  "board conditions": flags(parsed("board/board-conditions.ts")),
  "board audit": flags(parsed("board/board-audit.ts")),
  "board routine": {},
  "board tidy": flags(parsed("board/board-tidy.ts")),
  "board release": flags(parsed("board/board-release.ts")),
  "board follow": flags(parsed("board/board-follow.ts")),
  "board events": flags(parsed("board/board-events.ts")),
  "board auto-check": flags(parsed("board/auto-check.ts")),
}

// 여러 동작이 옵션 표 하나를 함께 쓰는 스크립트. 동작마다 받는 것을 적고 아래 테스트가 합이 파서의 표와 같은지 본다
const RELAY_COMMON = ["repo", "board", "run"]
const OPEN_MAIN = ["open-main", "agent", "model", "after-unknown"]
const ANSWER = ["reason", "run", "repo", "not-main"]
const CLOSE = ["knowledge", "no-knowledge", "scope-version", "result-file", "json", ...ANSWER]
const SHARED: Record<string, Record<string, string[]>> = {
  "request/orch-request.ts": {
    "request send": ["to", "title", "body", "body-file", "notice", "delivery-id", "json", "repo", "run", ...OPEN_MAIN],
    "request receiver": ["to", "repo", "json"],
    "request get": ["repo", "to", "id", "delivery-id", "run", "after-version", "json"],
    "request accept": ANSWER,
    "request hold": ANSWER,
    "request reject": ANSWER,
    "request done": CLOSE,
    "request fail": CLOSE,
    "request list": ["open", "repo"],
    "request propose-scope": ["to", "repo", "run", "proposal-id", "scope-version", "body-file", "json"],
    "request answer-scope": ["repo", "run", "proposal-id", "decision", "reason", "json"],
    "request mark-scope-applied": ["repo", "scope-version", "json"],
  },
  "relay/orch-relay.ts": {
    "relay ask": ["kind", "question", "question-file", "dispatch", "message", "revise", "fallback", ...RELAY_COMMON],
    "relay close": ["by", "answer", "answer-file", ...RELAY_COMMON],
    "relay answer": ["answer", "answer-file", "followup", "via", ...RELAY_COMMON],
    "relay show": ["delivered", ...RELAY_COMMON],
    "relay status": RELAY_COMMON,
  },
  "test-times/orch-test-times.ts": {
    "test-times record": ["probe", "source", "summary", "machine", "run-id", "sha", "at", "format", "repo"],
    "test-times top": ["limit", "repo"],
    "test-times check": ["repo"],
  },
  "loop/orch-loop.ts": {
    "loop start": ["take-over", "confirmed", "run", "repo", "specs-dir"],
    "loop stop": ["all", "force", "run", "repo"],
    "loop status": ["repo"],
    "loop run": ["once", "run", "repo", "specs-dir"],
  },
  "verification/orch-verification.ts": {
    "verification request": ["branch", "reason", "assign", "assign-self", "repo"],
    "verification status": ["branch", "json", "repo"],
    "verification result": ["branch", "commit", "verdict", "required", "blocking", "evidence", "repo"],
    "verification cancel": ["branch", "cause", "reason", "repo"],
  },
  "worker/launch-wait.ts": { "worker wait-list": ["json", "repo"], "worker wait-drop": ["repo", "not-main"] },
  "worker/cloud.ts": { "worker cloud-list": ["json", "repo"], "worker cloud-done": ["id", "repo", "not-main"], "worker cloud-setup": ["repo", "not-main"] },
  "worker/pause-worker.ts": { "worker pause": ["dispatch", "reason", "not-main"], "worker unpause": ["dispatch", "not-main"] },
  "worker/make-worktree.ts": { "worker worktree": ["spec", "name", "base", "resume-remote", "repo", "not-main"], "worker check": ["spec"] },
  "work/work-mode.ts": { "work on": ["until", "repo"], "work off": ["repo"], "work status": ["json", "repo"] },
  "worktree/verify-worktree.ts": { "worktree verify-add": ["name", "sha", "repo"], "worktree verify-remove": ["name", "repo"] },
}
// 위치 인자를 진입점이 바꿔 넘기는 옵션. 사람이 직접 쓰지 않아 도움말에 적지 않는다
const POSITIONAL = ["item", "id"]
// 진입점이 동작 이름에서 바꿔 넘기거나 상주 루프가 틱 자식에게만 넘기는 옵션
const ENTRY_ONLY = ["start", "stop", "status", "foreground", "tick", "tick-number", "fast", "slow", "check"]
// 동작마다 받는 옵션. 아래 테스트가 합이 파서의 표와 같은지 본다
const KNOWLEDGE: Record<string, string[]> = {
  add: ["criteria-checked", "layer", "topic", "fact", "source", "repo-doc", "fix", "repo"],
  list: ["open", "repo"],
  set: ["id", "status", "note", "repo"],
  bundle: ["rebuild", "repo", "not-main"],
  send: ["card", "version", "chat", "direct", "run", "repo", "not-main", ...OPEN_MAIN],
  moved: ["file", "id", "none", "repo"],
  harvest: ["repo"],
  search: ["topic", "repo"],
  public: ["bundle", "version", "confirm", "by", "exclude", "reason", "edit", "file", "repo"],
}
const STUDY: Record<string, string[]> = {
  list: ["open", "today", "date", "repo"],
  add: ["slug", "topic", "question", "origin", "ref", "memo", "repo"],
  set: ["slug", "status", "note", "repo"],
  migrate: ["slug", "trash", "repo"],
}
const FEEDBACK: Record<string, string[]> = {
  list: ["open", "repo"],
  add: ["slug", "title", "target", "skill", "file", "situation", "problem", "want", "evidence", "cause", "times", "lost", "unguarded", "repo"],
  set: ["slug", "status", "target", "repo"],
  migrate: ["apply", "trash", "repo"],
  collect: ["trash"],
  notify: ["trash"],
}
const NIGHT: Record<string, string[]> = {
  add: ["section", "text", "item", "recommend", "keep", "repo", "run"],
  check: ["repo", "run"],
  morning: ["repo", "run", "not-main"],
  brief: ["file", "report", "repo", "run"],
}
const FOLLOWUP: Record<string, string[]> = {
  list: ["all", "repo"],
  done: ["note", "no-finish", "run", "repo", "not-main"],
}
// orch worker launch 가 spec-lint 를 부를 때만 넘기는 옵션. 뜻은 spec-lint.ts 머리 주석에 있다
const LINT_INTERNAL = ["spec-ref", "spec-root", "worktree", "recommended"]
// 상주 루프가 다른 저장소를 정리할 때만 넘기는 옵션. 뜻은 cleanup/steps/cli.ts 의 SWEEP_OPTIONS 에 있다. 그 정리가 부르는 `cleanup worktree` 도 other-repo 를 받는다
const REMOVE_INTERNAL = ["other-repo", "look", "keep-ignored"]
const SWEEP_INTERNAL = ["other-repo", "notice-run", "until", "at-least-one"]
// 옛 지시서가 넘겨도 받아 주지만 하는 일이 없는 옵션
const ASK_IGNORED = ["resume", "timeout-ms", "max-wait"]
const groupFlags = (group: string, table: Record<string, string[]>) => Object.fromEntries(Object.entries(table).map(([verb, names]) => [`${group} ${verb}`, flags(names)]))

const SCRIPT_OPTIONS: Record<string, object> = {
  ...groupFlags("knowledge", KNOWLEDGE),
  ...groupFlags("study", STUDY),
  ...groupFlags("feedback", FEEDBACK),
  ...groupFlags("night", NIGHT),
  ...groupFlags("followup", FOLLOWUP),
  ...BOARD_OPTIONS,
  ...Object.fromEntries(Object.values(SHARED).flatMap((table) => Object.entries(table).map(([name, names]) => [name, flags(names)]))),
  doctor: flags(parsed("doctor/orch-doctor.ts")),
  "doctor migrate-hooks": flags(parsed("doctor/migrate-hooks.ts")),
  "doctor gh-usage": flags(["repo"]),
  "doctor install-cli": flags(parsed("doctor/install-cli.ts")),
  "doctor trust-hooks": flags(parsed("doctor/trust-hooks.ts")),
  "question close": flags(parsed("question/close-question.ts").filter((name) => !POSITIONAL.includes(name))),
  init: flags(parsed("init/orch-init.ts")),
  "routing models": flags(parsed("routing/routing-models.ts")),
  "routing report": flags(parsed("routing/routing-report.ts")),
  "routing tasks": flags(parsed("routing/routing-tasks.ts")),
  "routing recommend": flags(parsed("routing/routing-recommend.ts")),
  dashboard: flags(["port"]),
  "distribute status": flags(parsed("distribute/distribute-status.ts")),
  "loop stalled": flags(parsed("loop/stalled-workers.ts")),
  "worker launch": flags(parsed("worker/launch-worker.ts")),
  "worker send": flags("dispatch body body-file reply-to no-reply fix-pr take-over hold spec note origin run agent model effort not-main".split(" ")),
  "worker screen": {},
  "worker report": flags(parsed("worker/worker-report.ts")),
  "worker ask": flags(parsed("worker/worker-ask.ts").filter((name) => !ASK_IGNORED.includes(name))),
  "worker adopt": flags(parsed("worker/adopt-sessions.ts")),
  "worker resume": flags(parsed("worker/resume-worker.ts")),
  "worker relaunch": flags(parsed("worker/relaunch-worker.ts")),
  "worker continue": flags(parsed("worker/continue-worker.ts")),
  "worker deny": {},
  "worker link-profile": flags(parsed("worker/link-claude-profile.ts")),
  "worktree temp-add": flags(parsed("worktree/temp-worktree.ts")),
  "cleanup keep": flags(parsed("cleanup/keep-worktree.ts")),
  "cleanup discard": flags(parsed("cleanup/discard.ts")),
  "worker limit-clear": flags(parsed("worker/limit-clear.ts")),
  // 띄우기만 넘기는 옵션(LINT_INTERNAL)은 lint 도움말에 적지 않는다
  "spec lint": flags(parsed("spec/spec-lint.ts").filter((name) => !LINT_INTERNAL.includes(name))),
  "spec review": flags(parsed("spec/review-spec.ts").filter((name) => name !== "pr")),
  "spec migrate": flags(parsed("spec/spec-migrate.ts")),
  "spec common-check": flags(parsed("spec/common-check.ts")),
  "spec common-migrate": flags(parsed("spec/common-migrate.ts")),
  "spec line": flags(parsed("spec/spec-line.ts")),
  "fragments sync": flags(parsed("fragments/sync.ts")),
  paths: flags(parsed("paths/orch_paths.ts")),
  status: flags(parsed("status/orch-status.ts")),
  "session wrapup": flags(parsed("session/session-wrapup.ts")),
  "ci log": flags(parsed("ci/ci-log.ts")),
  "pr reply": flags(parsed("pr/pr-reply.ts")),
  "slot heavy": flags(["exclusive", "slot-dir", "slots"]),
  "slot mem": {},
  "slot docker": flags(["min-disk", "min-mem", "wait"]),
  "test-times bench": flags(matched("test-times/bench.ts", /arg === "--([a-z-]+)"/g)),
  "cleanup sweep": Object.fromEntries(Object.entries(SWEEP_OPTIONS).filter(([name]) => !SWEEP_INTERNAL.includes(name))),
  "cleanup worktree": Object.fromEntries(Object.entries(WORKTREE_OPTIONS).filter(([name]) => !REMOVE_INTERNAL.includes(name))),
  "cleanup handoff": HANDOFF_OPTIONS,
  "queue merge": flags(MERGE_OWN),
  "queue run": flags(RUN_OWN),
  "queue finish": flags([...Object.keys(FINISH_OPTIONS), "not-main"]),
  // gate 는 머지 큐 옵션을 다 받지만 쓰는 것만 적는다
  "queue gate": flags([
    "wait",
    "max-wait",
    "no-review-request",
    "review-timeout",
    "repo",
    "required",
    "required-check",
    "allow-fail",
    "allow-fail-check",
    "threads-cmd",
    "declined-bot",
    "review-cap-ack",
  ]),
  "queue batch-check": flags(parsed("queue/batch-check.ts")),
  "queue review-request": flags(parsed("queue/review-request.ts")),
  "queue stop": flags(parsed("queue/queue-stop.ts")),
  "queue conflicts": flags(parsed("queue/notify-conflicts.ts")),
  "queue overlap": flags(parsed("queue/overlap_units.ts")),
  "queue reserve": flags(parsed("queue/reserve-migration.ts").filter((name) => name !== "prune")),
  "queue reserve prune": flags(["repo", "not-main"]),
  "config show": flags(["all", "repo", "machine"]),
  "config get": flags(["repo", "machine"]),
  "config set": flags(["json", "repo", "machine"]),
  "config unset": flags(["repo", "machine"]),
}

export function overLimit(doc: HelpDoc, limit: number): string | null {
  const length = [...renderHelp(doc)].length
  return length > limit ? `${doc.command} 도움말이 ${length}자로 상한 ${limit}자를 넘었다. 글을 줄이거나 EXCEPTIONS 에 이유를 적는다` : null
}

// 사용법 줄의 옵션과 스크립트가 받는 옵션 가운데 옵션 설명에 없는 것
export function missingOptions(doc: HelpDoc, accepted: string[]): string[] {
  // `--a, --b` 처럼 한 줄에 여럿을 적을 수 있다
  const listed = new Set(doc.options.flatMap(([name]) => name.split(/[\s,]+/)))
  const used = usageLine(doc).match(/--[a-z][a-z-]*/g) ?? []
  return [...new Set([...used, ...accepted])].filter((name) => !listed.has(name)).sort()
}

const sample: HelpDoc = {
  command: "orch x y",
  purpose: "용도",
  args: "[--a]",
  options: [["--a", "뜻"]],
  exit: "0",
}

describe("명령 도움말", () => {
  test("한 명령의 도움말은 상한이나 이유를 적은 예외 상한을 넘지 않는다", () => {
    const problems = Object.entries(HELP).map(([name, doc]) => overLimit(doc, EXCEPTIONS[name]?.limit ?? LIMIT))
    assert.deepEqual(problems.filter(Boolean), [])
    for (const [group, guide] of Object.entries(GROUP_GUIDE)) assert.ok([...guide].length <= LIMIT, `${group} 묶음 안내가 ${[...guide].length}자로 상한 ${LIMIT}자를 넘었다`)
    for (const [name, { reason }] of Object.entries(EXCEPTIONS)) assert.ok(reason.trim() && HELP[name], `${name} 예외에는 이유가 있어야 하고 도움말이 있는 명령이어야 한다`)
  })

  test("사용법과 스크립트가 받는 옵션은 도움말에 빠짐없이 있다", () => {
    for (const [name, doc] of Object.entries(HELP)) {
      const accepted = Object.keys(SCRIPT_OPTIONS[name] ?? {})
        .filter((key) => key !== "help")
        .map((key) => `--${key}`)
      assert.ok(SCRIPT_OPTIONS[name], `${name}: SCRIPT_OPTIONS 에 옵션 표를 더한다`)
      assert.deepEqual(missingOptions(doc, accepted), [], `${name} 도움말에 옵션 설명이 빠졌다`)
    }
  })

  test("board-edit 와 board-approval 의 동작별 옵션 목록은 파서가 받는 옵션을 빠뜨리지 않는다", () => {
    for (const [file, table] of [
      ["board/board-edit.ts", BOARD_EDIT],
      ["board/board-approval.ts", APPROVAL],
    ] as const) {
      const union = new Set(Object.values(table).flat())
      assert.deepEqual(
        parsed(file).filter((name) => name !== "help" && !union.has(name)),
        [],
        `${file}: 새 옵션을 동작별 목록과 도움말에 더한다`,
      )
    }
  })

  test("request, relay, test-times, worktree, loop, worker 의 동작별 옵션 목록은 파서가 받는 옵션을 빠뜨리지 않는다", () => {
    for (const [file, table] of Object.entries(SHARED)) {
      const union = new Set(Object.values(table).flat())
      assert.deepEqual(
        parsed(file).filter((name) => name !== "help" && ![...POSITIONAL, ...ENTRY_ONLY].includes(name) && !union.has(name)),
        [],
        `${file}: 새 옵션을 동작별 목록과 도움말에 더한다`,
      )
    }
  })

  test("knowledge 와 night, followup 의 동작별 옵션 목록은 파서가 받는 옵션을 빠뜨리지 않는다", () => {
    for (const [file, table] of [
      ["knowledge/knowledge-candidates.ts", KNOWLEDGE],
      ["night/night-log.ts", NIGHT],
      ["followup/orch-followup.ts", FOLLOWUP],
    ] as const) {
      const union = new Set(Object.values(table).flat())
      assert.deepEqual(
        parsed(file).filter((name) => name !== "help" && !union.has(name)),
        [],
        `${file}: 새 옵션을 동작별 목록과 도움말에 더한다`,
      )
    }
  })

  test("은퇴하지 않은 명령은 도움말이 있거나 옮기지 않은 묶음이고 그 목록은 늘지 않는다", () => {
    const live = COMMANDS.filter((c) => !c.retired)
    const lacking = live.filter((c) => !UNMIGRATED_GROUPS.includes(c.group) && !HELP[c.verb === null ? c.group : `${c.group} ${c.verb}`])
    assert.deepEqual(
      lacking.map((c) => c.usage),
      [],
      "lib/help 에 도움말을 더한다",
    )
    assert.deepEqual(
      UNMIGRATED_GROUPS.filter((g) => !FIRST_UNMIGRATED.includes(g)),
      [],
      "옮기지 않은 묶음을 새로 더하지 않는다",
    )
    assert.deepEqual(
      Object.keys(HELP).filter((name) => UNMIGRATED_GROUPS.includes(name.split(" ")[0])),
      [],
      "옮긴 묶음은 UNMIGRATED_GROUPS 에서 뺀다",
    )
  })

  test("상한을 넘긴 도움말과 빠진 옵션은 걸리고 안쪽이면 걸리지 않는다", () => {
    const length = [...renderHelp(sample)].length
    assert.equal(overLimit(sample, length), null)
    assert.match(overLimit(sample, length - 1) ?? "", /상한/)
    assert.deepEqual(missingOptions(sample, ["--a"]), [])
    assert.deepEqual(missingOptions(sample, ["--b"]), ["--b"])
    assert.deepEqual(missingOptions({ ...sample, args: "[--a] [--c]" }, []), ["--c"])
  })
})

// 글에 적힌 `orch <묶음> <동작>` 가운데 명령 표에 없거나 없어진 것. 주석 줄은 사람에게 보이지 않아 보지 않는다.
// 「orch wait 는 없어졌다」 처럼 없어졌다고 알리는 문장은 안내가 아니라 뺀다
function staleCommands(text: string): string[] {
  const found: string[] = []
  for (const line of text.split("\n")) {
    if (/^\s*\/\//.test(line)) continue
    for (const m of line.matchAll(/(?<![\w./-])orch ([a-z][a-z-]*)((?: [a-z][a-z-]*)*)/g)) {
      const words = m[2].trim().split(" ").filter(Boolean)
      const rows = COMMANDS.filter((c) => c.group === m[1])
      const row = rows.filter((c) => c.verb !== null && c.verb.split(" ").every((word, i) => words[i] === word)).sort((a, b) => (b.verb as string).length - (a.verb as string).length)[0]
      const bare = rows.find((c) => c.verb === null)
      // `orch board approval` 처럼 두 낱말 동작의 앞 낱말과 `orch board` 처럼 묶음만 적은 것은 도움말이 있는 이름이다
      const lead = rows.some((c) => !c.retired) && (words.length === 0 || rows.some((c) => c.verb?.startsWith(`${words[0]} `)))
      const live = row ? !row.retired : bare ? !bare.retired : lead
      if ((GROUPS.includes(m[1]) && live) || /^`? (?:는|은) 없어졌다/.test(line.slice((m.index ?? 0) + m[0].length))) continue
      found.push(m[0])
    }
  }
  return found
}

describe("안내하는 명령", () => {
  test("훅과 도움말의 안내 문구는 지금 있는 orch 명령만 가리킨다", () => {
    const root = join(SCRIPTS, "..")
    const found = ["hooks", "hooks/lib", "scripts/lib/help"].flatMap((dir) =>
      readdirSync(join(root, dir))
        .filter((name) => name.endsWith(".ts") && !name.endsWith(".spec.ts"))
        .flatMap((name) => staleCommands(readFileSync(join(root, dir, name), "utf8")).map((command) => `${dir}/${name}: ${command}`)),
    )
    assert.deepEqual(found, [])
  })

  test("없어진 명령, 모르는 동작과 묶음은 걸리고 지금 있는 명령과 없어졌다는 알림은 걸리지 않는다", () => {
    assert.deepEqual(staleCommands("`orch worker nudge` 를 쓴다\n`orch wait triage` 와 `orch worker nope`, `orch nope run`"), [
      "orch worker nudge",
      "orch wait triage",
      "orch worker nope",
      "orch nope run",
    ])
    assert.deepEqual(staleCommands("`orch worker send --dispatch <id>` 와 `orch board approval`, `orch slot --help`\n`orch wait` 는 없어졌다\n// orch worker nudge"), [])
  })
})
