// 도움말이 다시 늘거나 옵션을 빠뜨리지 않는지 본다. 도움말 원본은 scripts/lib/help/ 다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { OPTIONS as HANDOFF_OPTIONS } from "../../scripts/cleanup/handoff-cleanup.ts"
import { OPTIONS as WORKTREE_OPTIONS } from "../../scripts/cleanup/remove-worktree.ts"
import { SWEEP_OPTIONS } from "../../scripts/cleanup/steps/cli.ts"
import { FINISH_OPTIONS } from "../../scripts/core/finish-options.ts"
import { QUEUE_VALUE_OPTIONS } from "../../scripts/core/queue-options.ts"
import { COMMANDS } from "../../scripts/lib/commands.ts"
import { renderHelp, usageLine } from "../../scripts/lib/help/format.ts"
import type { HelpDoc } from "../../scripts/lib/help/format.ts"
import { HELP, UNMIGRATED_GROUPS } from "../../scripts/lib/help/index.ts"

const LIMIT = 1000
// 상한을 넘겨야 하는 명령과 이유
const EXCEPTIONS: Record<string, { limit: number; reason: string }> = {
  "queue run": { limit: 2000, reason: "머지 큐 옵션이 서른 개가 넘고 queue merge 와 queue gate 도 이 목록을 가리킨다" },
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
  "routing",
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

const SCRIPT_OPTIONS: Record<string, object> = {
  "cleanup sweep": SWEEP_OPTIONS,
  "cleanup worktree": WORKTREE_OPTIONS,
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

const sample: HelpDoc = { command: "orch x y", purpose: "용도", args: "[--a]", options: [["--a", "뜻"]], exit: "0" }

describe("명령 도움말", () => {
  test("한 명령의 도움말은 상한이나 이유를 적은 예외 상한을 넘지 않는다", () => {
    const problems = Object.entries(HELP).map(([name, doc]) => overLimit(doc, EXCEPTIONS[name]?.limit ?? LIMIT))
    assert.deepEqual(problems.filter(Boolean), [])
    for (const [name, { reason }] of Object.entries(EXCEPTIONS)) assert.ok(reason.trim() && HELP[name], `${name} 예외에는 이유가 있어야 하고 도움말이 있는 명령이어야 한다`)
  })

  test("사용법과 스크립트가 받는 옵션은 도움말에 빠짐없이 있다", () => {
    for (const [name, doc] of Object.entries(HELP)) {
      const accepted = Object.keys(SCRIPT_OPTIONS[name] ?? {})
        .filter((key) => key !== "help")
        .map((key) => `--${key}`)
      assert.ok(accepted.length > 0, `${name}: SCRIPT_OPTIONS 에 옵션 표를 더한다`)
      assert.deepEqual(missingOptions(doc, accepted), [], `${name} 도움말에 옵션 설명이 빠졌다`)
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
