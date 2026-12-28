// orch 명령 표. `orch <묶음> <동작> [인자]` 새 꼴과 옛 이름(`bin/orch.ts <스크립트 이름>`)을 스크립트와 인자로 푸는 유일한 원본이다.
// 진입점(bin/orch.ts), 문맥 채우기(lib/coordinator/context.ts), doctor 의 문서 판정, 훅의 대기 판정이 이 표를 읽는다.
// 계약은 docs/features/orch/orch-cli/spec.md 의 「명령 표」 와 design.md 의 「명령 표 항목」 이다. 판정 규칙은 스크립트가 소유하고 이 표는 이름과 인자만 바꾼다.
//
// 새 꼴을 푸는 차례(resolveNew):
//     1. 첫 낱말이 묶음, 다음 낱말(두 낱말 동작은 둘)이 그 묶음의 동작이면 그 행이다. 동작이 아니면 동작 없는 행(verb null)이다
//     2. 사용자가 준 인자의 첫 `--` 앞에서 금지 플래그(forbid)를 찾는다. 줄여 쓴 꼴도 금지 플래그의 접두면 거부한다.
//        스크립트의 expandArgs 가 접두를 펼쳐 금지를 우회하기 때문이다. allow 에 적은 이름(그 스크립트의 옵션이면서
//        금지 플래그의 접두인 것, wait 의 --ack)과 정확히 같은 낱말은 거부하지 않는다
//     3. 위치 인자를 옵션으로 바꾼다(positional). 그다음 prepend 를 앞에 붙인다
// 옛 이름은 인자를 바꾸지 않는다. resolveLegacy 는 새 꼴 안내 문자열만 만든다.

import { existsSync, readFileSync, statSync } from "node:fs"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import { readyCommand } from "../core/verification.ts"
import { shQuote } from "./py.ts"

export type ContextName = "repo" | "run" | "specs-dir" | "loop-repo"

export type Command = {
  group: string
  verb: string | null
  script: string
  prepend: string[]
  // required 면 위치 인자도 그 옵션도 없을 때 사용법 오류다. 없이 돌면 동작을 고르는 옵션이 빠져 다른 동작이 된다
  positional: { flag: string; repeat: boolean; context?: ContextName; required?: boolean; what?: string } | null
  context: ContextName[]
  explicit: Partial<Record<ContextName, RegExp[]>>
  required: ContextName[]
  runFrom: "any" | "run-current"
  skip: (args: string[]) => ContextName[]
  forbid: string[]
  allow: string[]
  passthrough: boolean
  // 참이면 진입점이 설정 참고 파일을 갱신하지 않는다. 파일을 바꾸지 않는다고 약속한 명령에 둔다
  readOnly: (args: string[]) => boolean
  legacy: { name: string; flags: string[] } | null
  usage: string
  retired?: { since: string; doc: string; guidance?: string }
}

type Row = Partial<Command> & Pick<Command, "group" | "verb" | "script" | "usage">

const none = (): ContextName[] => []

// 첫 `--` 앞의 인자. 그 뒤는 다른 명령에 넘어가는 인자라 읽지 않는다
export function beforeDashes(args: string[]): string[] {
  const i = args.indexOf("--")
  return i < 0 ? args : args.slice(0, i)
}

export function hasFlag(args: string[], name: string): boolean {
  return beforeDashes(args).some((a) => a === `--${name}` || a.startsWith(`--${name}=`))
}

// 연동 호출의 원본 저장소와 선택 사항인 Run 은 호출자가 준 값만 쓴다. 본문에 들어간 옵션 모양의 값은 건너뛴다.
export function hasRequestJsonArgs(args: string[]): boolean {
  const tokens = beforeDashes(args)
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i].startsWith("--")) continue
    const [name, value] = tokens[i].slice(2).split("=", 2)
    if (name && ["json", "delivery-id", "after-version"].some((option) => option.startsWith(name))) return true
    if (value === undefined && (name === "body" || (name.length >= 2 && "title".startsWith(name)) || (name.length >= 3 && "reason".startsWith(name)) || name === "no-knowledge")) i++
  }
  return false
}

function countFlag(args: string[], name: string): number {
  return beforeDashes(args).filter((a) => a === `--${name}` || a.startsWith(`--${name}=`)).length
}

const LOOP_FORBID = ["--start", "--stop", "--status", "--foreground", "--tick"]

const ROWS: Row[] = [
  // wait
  {
    group: "wait",
    verb: null,
    script: "wait/wait-important.ts",
    context: ["run", "loop-repo"],
    required: ["run"],
    forbid: ["--ack-lost"],
    allow: ["--ack"],
    legacy: { name: "wait-important", flags: [] },
    usage: "orch wait [--ack <delivery>] [--types …] [--timeout-ms …] [--loop-repo <저장소>]",
  },
  {
    group: "wait",
    verb: "ack-lost",
    script: "wait/wait-important.ts",
    positional: { flag: "--ack-lost", repeat: true, required: true, what: "dispatch" },
    context: ["run"],
    required: ["run"],
    legacy: { name: "wait-important", flags: ["--ack-lost"] },
    usage: "orch wait ack-lost <dispatch>...",
  },
  {
    group: "wait",
    verb: "triage",
    script: "wait/triage-messages.ts",
    context: ["run"],
    skip: (a) => (hasFlag(a, "live") ? [] : ["run"]),
    legacy: { name: "triage-messages", flags: [] },
    usage: "orch wait triage <파일>... | orch wait triage --live",
  },
  { group: "wait", verb: "user-active", script: "wait/user-active.ts", legacy: { name: "user-active", flags: [] }, usage: "orch wait user-active [--terminal <터미널>]" },
  { group: "wait", verb: "questions", script: "wait/watch-questions.ts", context: ["run", "repo"], legacy: { name: "watch-questions", flags: [] }, usage: "orch wait questions [--once]" },
  // loop
  {
    group: "loop",
    verb: "start",
    script: "loop/orch-loop.ts",
    prepend: ["--start"],
    context: ["repo", "run", "specs-dir"],
    forbid: LOOP_FORBID,
    legacy: { name: "orch-loop", flags: ["--start"] },
    usage: "orch loop start [--take-over [--confirmed <사용자 답>]]",
  },
  {
    group: "loop",
    verb: "stop",
    script: "loop/orch-loop.ts",
    prepend: ["--stop"],
    context: ["repo", "run"],
    forbid: LOOP_FORBID,
    skip: (a) => (hasFlag(a, "all") ? ["run"] : []),
    legacy: { name: "orch-loop", flags: ["--stop"] },
    usage: "orch loop stop [--all] [--force]",
  },
  {
    group: "loop",
    verb: "status",
    script: "loop/orch-loop.ts",
    prepend: ["--status"],
    context: ["repo"],
    forbid: LOOP_FORBID,
    legacy: { name: "orch-loop", flags: ["--status"] },
    usage: "orch loop status",
  },
  {
    group: "loop",
    verb: "run",
    script: "loop/orch-loop.ts",
    prepend: ["--foreground"],
    context: ["repo", "run", "specs-dir"],
    forbid: LOOP_FORBID,
    legacy: { name: "orch-loop", flags: ["--foreground"] },
    usage: "orch loop run [--once]",
  },
  { group: "loop", verb: "stalled", script: "loop/stalled-workers.ts", context: ["repo"], legacy: { name: "stalled-workers", flags: [] }, usage: "orch loop stalled [--json]" },
  // question
  {
    group: "question",
    verb: "close",
    script: "question/close-question.ts",
    positional: { flag: "--id", repeat: false, required: true, what: "질문 id" },
    usage: "orch question close <질문 id> --reason <이유>",
  },
  // worker
  { group: "worker", verb: "limit-clear", script: "worker/limit-clear.ts", context: ["run"], required: ["run"], usage: "orch worker limit-clear <제공자>" },
  {
    group: "worker",
    verb: "launch",
    script: "worker/launch-worker.ts",
    context: ["run", "repo"],
    skip: (a) => (hasFlag(a, "worktree") ? ["repo"] : []),
    legacy: { name: "launch-worker", flags: [] },
    usage: "orch worker launch --spec <지시서> --name <이름> [launch 옵션] [-- <worker 인자>]",
  },
  {
    group: "worker",
    verb: "send",
    script: "worker/send-to-worker.ts",
    context: ["run"],
    runFrom: "run-current",
    legacy: { name: "send-to-worker", flags: [] },
    usage: "orch worker send --dispatch <id> (--body <글> | --body-file <파일>) [--hold <대기 조건>]",
  },
  {
    group: "worker",
    verb: "nudge",
    script: "worker/nudge-worker.ts",
    forbid: ["--state"],
    legacy: { name: "nudge-worker", flags: [] },
    usage: "orch worker nudge --terminal <터미널> [--text <글>]",
  },
  {
    group: "worker",
    verb: "screen",
    script: "worker/nudge-worker.ts",
    prepend: ["--state"],
    positional: { flag: "--terminal", repeat: false, required: true, what: "터미널" },
    forbid: ["--state"],
    legacy: { name: "nudge-worker", flags: ["--state"] },
    usage: "orch worker screen <터미널>",
  },
  {
    group: "worker",
    verb: "report",
    script: "worker/worker-report.ts",
    legacy: null,
    usage: `${readyCommand("<PR>")} | orch worker report (--body <본문> | --body-file <파일>)`,
  },
  {
    group: "worker",
    verb: "ask",
    script: "worker/worker-ask.ts",
    legacy: { name: "worker-ask", flags: [] },
    usage: "orch worker ask --from <터미널> (--question <질문> | --question-file <파일>) [--decision]",
  },
  {
    group: "worker",
    verb: "adopt",
    script: "worker/adopt-sessions.ts",
    context: ["run", "repo"],
    skip: (a) => (hasFlag(a, "apply") ? [] : ["run"]),
    legacy: { name: "adopt-sessions", flags: [] },
    usage: "orch worker adopt [--apply <터미널>]",
  },
  // 푸는 동작은 unpause 다. resume 은 끊긴 worker 를 다시 띄우는 아래 명령이고 인자도 같다
  { group: "worker", verb: "pause", script: "worker/pause-worker.ts", prepend: ["pause"], usage: "orch worker pause --dispatch <id> --reason <이유>" },
  { group: "worker", verb: "unpause", script: "worker/pause-worker.ts", prepend: ["unpause"], usage: "orch worker unpause --dispatch <id>" },
  // Run 은 옛 dispatch 의 runId 를 쓴다. 문맥이 지금 Run 을 채우면 다른 Run 의 worker 를 엉뚱한 Run 으로 잇는다
  { group: "worker", verb: "resume", script: "worker/resume-worker.ts", context: ["repo"], usage: "orch worker resume --dispatch <id>" },
  { group: "worker", verb: "wait-list", script: "worker/launch-wait.ts", prepend: ["list"], context: ["repo"], usage: "orch worker wait-list [--json]" },
  { group: "worker", verb: "cloud-list", script: "worker/cloud.ts", prepend: ["list"], context: ["repo"], usage: "orch worker cloud-list [--json]" },
  { group: "worker", verb: "cloud-done", script: "worker/cloud.ts", prepend: ["done"], context: ["repo"], usage: "orch worker cloud-done --id <id>" },
  { group: "worker", verb: "cloud-setup", script: "worker/cloud.ts", prepend: ["setup"], context: ["repo"], usage: "orch worker cloud-setup" },
  {
    group: "worker",
    verb: "wait-drop",
    script: "worker/launch-wait.ts",
    prepend: ["drop"],
    context: ["repo"],
    positional: { flag: "--id", repeat: false, required: true, what: "대기 항목 ID" },
    usage: "orch worker wait-drop <id>",
  },
  // Run 은 지금 코디네이터의 Run(run-current)이다. 옛 dispatch 의 Run 과 다르면 스크립트가 거부해 다른 Run 의 worker 를 다시 띄우지 않는다
  {
    group: "worker",
    verb: "relaunch",
    script: "worker/relaunch-worker.ts",
    context: ["run", "repo"],
    required: ["run"],
    runFrom: "run-current",
    usage: "orch worker relaunch --dispatch <id> [--dirty-ack <이유>] [--working-ack <이유>] [-- --agent <에이전트> --model <모델> [--effort <effort>]]",
  },
  // Run 은 띄우기 기록의 Run 이다. 문맥이 지금 Run 을 채우면 다른 Run 의 worker 에 후속 Task 를 잘못 붙인다
  { group: "worker", verb: "continue", script: "worker/continue-worker.ts", context: ["repo"], usage: "orch worker continue --dispatch <id>" },
  {
    group: "worker",
    verb: "worktree",
    script: "worker/make-worktree.ts",
    positional: { flag: "--repo", repeat: false, context: "repo" },
    context: ["repo"],
    forbid: ["--check"],
    legacy: { name: "make-worktree", flags: [] },
    usage: "orch worker worktree [<저장소>] --spec <지시서> --name <이름>",
  },
  {
    group: "worker",
    verb: "check",
    script: "worker/make-worktree.ts",
    positional: { flag: "--check", repeat: false, required: true, what: "워크트리" },
    forbid: ["--check"],
    legacy: { name: "make-worktree", flags: ["--check"] },
    usage: "orch worker check <워크트리> --spec <지시서>",
  },
  { group: "worker", verb: "deny", script: "worker/worktree-deny.ts", legacy: { name: "worktree-deny", flags: [] }, usage: "orch worker deny <워크트리>" },
  { group: "worker", verb: "link-profile", script: "worker/link-claude-profile.ts", legacy: { name: "link-claude-profile", flags: [] }, usage: "orch worker link-profile [대상] [--apply]" },
  // queue
  {
    group: "queue",
    verb: "merge",
    script: "queue/merge-with-finish.ts",
    context: ["repo", "run"],
    explicit: { run: [/^--finish-arg=--run(=|$)/, /^--sweep-arg=--run(=|$)/] },
    legacy: { name: "merge-with-finish", flags: [] },
    usage: "orch queue merge <PR>...",
  },
  { group: "queue", verb: "run", script: "queue/merge_queue.ts", context: ["repo"], legacy: { name: "merge_queue", flags: [] }, usage: "orch queue run <PR>..." },
  { group: "queue", verb: "finish", script: "queue/finish-pr.ts", context: ["repo", "run"], legacy: { name: "finish-pr", flags: [] }, usage: "orch queue finish <PR>" },
  {
    group: "queue",
    verb: "ready",
    script: "queue/ci-ready.ts",
    legacy: { name: "ci-ready", flags: [] },
    usage: "orch queue ready (폐기됨)",
    retired: { since: "draft-ci", doc: "orch queue --help", guidance: "보류가 없으면 Ready 로 연다." },
  },
  { group: "queue", verb: "gate", script: "queue/gate.ts", context: ["repo"], legacy: null, usage: "orch queue gate <PR>" },
  { group: "queue", verb: "batch-check", script: "queue/batch-check.ts", context: ["repo"], legacy: null, usage: "orch queue batch-check <PR>..." },
  { group: "queue", verb: "review-request", script: "queue/review-request.ts", context: ["repo"], legacy: null, usage: "orch queue review-request <PR>" },
  { group: "queue", verb: "stop", script: "queue/queue-stop.ts", context: ["repo"], legacy: null, usage: "orch queue stop [--pid <pid>]" },
  { group: "queue", verb: "conflicts", script: "queue/notify-conflicts.ts", context: ["repo", "run"], legacy: { name: "notify-conflicts", flags: [] }, usage: "orch queue conflicts" },
  { group: "queue", verb: "overlap", script: "queue/overlap_units.ts", context: ["repo"], legacy: { name: "overlap_units", flags: [] }, usage: "orch queue overlap --base <ref> --head <ref>" },
  {
    group: "queue",
    verb: "reserve",
    script: "queue/reserve-migration.ts",
    context: ["repo"],
    forbid: ["--prune"],
    legacy: { name: "reserve-migration", flags: [] },
    usage: "orch queue reserve --module <모듈> --name <이름>",
  },
  {
    group: "queue",
    verb: "reserve prune",
    script: "queue/reserve-migration.ts",
    prepend: ["--prune"],
    context: ["repo"],
    forbid: ["--prune"],
    legacy: { name: "reserve-migration", flags: ["--prune"] },
    usage: "orch queue reserve prune",
  },
  // cleanup
  {
    group: "cleanup",
    verb: "sweep",
    script: "cleanup/cleanup-sweep.ts",
    context: ["repo", "run", "specs-dir"],
    skip: (a) => [...(hasFlag(a, "repo") ? (["repo"] as ContextName[]) : []), ...(countFlag(a, "repo") > 1 ? (["specs-dir"] as ContextName[]) : [])],
    legacy: { name: "cleanup-sweep", flags: [] },
    usage: "orch cleanup sweep [--apply]",
  },
  { group: "cleanup", verb: "worktree", script: "cleanup/remove-worktree.ts", legacy: { name: "remove-worktree", flags: [] }, usage: "orch cleanup worktree <워크트리>" },
  { group: "cleanup", verb: "keep", script: "cleanup/keep-worktree.ts", context: ["repo"], usage: "orch cleanup keep [<워크트리> --reason 이유 (--until 조건 | --forever) | --release <워크트리>]" },
  { group: "cleanup", verb: "discard", script: "cleanup/discard.ts", context: ["repo"], usage: "orch cleanup discard <워크트리|브랜치> | --ended [--confirm <지문>]" },
  { group: "cleanup", verb: "handoff", script: "cleanup/handoff-cleanup.ts", context: ["repo", "run"], legacy: { name: "handoff-cleanup", flags: [] }, usage: "orch cleanup handoff [--apply]" },
  // board
  ...[
    ["set", "<항목> [<상태>] [--title 제목] [--priority N|none]"],
    ["step", "<항목> <번호> done|undo|text [글] [--on 사건]|auto|ask|plain|wait [조건]"],
    ["add-step", "<항목> <글> [--on 사건]"],
    ["show", "<항목> [--json]"],
    ["del", "<항목> [--force] | --done"],
    ["clear-done", "<항목> | --all"],
    ["undo", "<항목>"],
    ["mark", "<항목> <줄> [--undo]"],
    ["worker-dismiss", "<항목> <워크트리 또는 dispatch>"],
    ["pr-row", "<항목> <번호>|--row-id <줄 id> [--progress <문구>] [--wait <문구>] [--assign <워크트리>] | --detach <PR> | --move <PR> [--merged]"],
    ["ignore", "<항목> <PR>"],
    ["check", "<항목> <번호> --command <명령> --expect <글> --pr <N> | --clear"],
    ["get", "<항목> <칸>|step <번호> [--json]"],
    ["list", "[--status <상태,...>] [--json]"],
  ].map(([verb, args]): Row => ({
    group: "board",
    verb,
    script: "board/board-edit.ts",
    prepend: [verb],
    context: ["repo"],
    usage: `orch board ${verb} ${args}`,
  })),
  { group: "board", verb: "answer", script: "board/board-answer.ts", context: ["repo"], usage: 'orch board answer <항목> [<줄>...] [<항목> [<줄>...]]... --text "<사용자의 답>"' },
  {
    group: "board",
    verb: "approval add",
    script: "board/board-approval.ts",
    prepend: ["add"],
    context: ["repo", "run"],
    runFrom: "run-current",
    usage: "orch board approval add <id> --title <제목> --kind <post|spec|step|real|command> [--keep-open] [--replace] [--replace-kind] [...]",
  },
  { group: "board", verb: "approval list", script: "board/board-approval.ts", prepend: ["list"], context: ["repo"], usage: "orch board approval list [--full]" },
  { group: "board", verb: "approval cancel", script: "board/board-approval.ts", prepend: ["cancel"], context: ["repo"], usage: "orch board approval cancel <id> [--reason <이유>]" },
  { group: "board", verb: "approval check", script: "board/board-approval.ts", prepend: ["check"], context: ["repo"], usage: "orch board approval check <id> [--version <버전>]" },
  {
    group: "board",
    verb: "approval decline-check",
    script: "board/board-approval.ts",
    prepend: ["decline-check"],
    context: ["repo"],
    usage: "orch board approval decline-check <id> --version <버전> --message-id <메시지 ID> [--finish [--step-text <단계 원문>] [--close-item] [--item-fingerprint <지문>]]",
  },
  { group: "board", verb: "claim", script: "board/board-claim.ts", prepend: ["claim"], context: ["repo"], usage: "orch board claim <항목> [--check]" },
  { group: "board", verb: "unclaim", script: "board/board-claim.ts", prepend: ["unclaim"], context: ["repo"], usage: "orch board unclaim <항목>" },
  { group: "board", verb: "issue", script: "board/board-issue.ts", context: ["repo"], usage: "orch board issue <항목> [--attach <번호 또는 주소>]" },
  {
    group: "board",
    verb: "handoff",
    script: "board/board-handoff.ts",
    context: ["repo", "run"],
    usage:
      "orch board handoff <항목> --on <환경> (--summary <글> | --prepare [--cancel]) | orch board handoff <항목> --return | orch board handoff --pull <인계 번호> | orch board handoff --sync [--relay-only]",
  },
  {
    group: "board",
    verb: "refresh",
    script: "board/board-refresh.ts",
    context: ["repo"],
    readOnly: (args) => hasFlag(args, "show") || hasFlag(args, "dry-run"),
    usage: "orch board refresh [--dry-run | --show] [--ask] [--json]",
  },
  {
    group: "board",
    verb: "conditions",
    script: "board/board-conditions.ts",
    context: ["repo"],
    readOnly: (args) => !args.includes("answer"),
    usage: "orch board conditions [--dry-run] [--json] | --pending [--pr <번호>] | answer --file <JSON> | --pr-block <이슈>",
  },
  { group: "board", verb: "routine", script: "board/board-routine.ts", context: [], readOnly: () => true, usage: "orch board routine <start|decide|night|wrapup|feedback|check|resume|worker>" },
  { group: "board", verb: "sync", script: "board/board-sync.ts", context: ["repo"], legacy: { name: "board-sync", flags: [] }, usage: "orch board sync" },
  {
    group: "board",
    verb: "audit",
    script: "board/board-audit.ts",
    context: ["repo"],
    readOnly: (args) => !hasFlag(args, "apply"),
    usage: "orch board audit [--apply] [--json]",
  },
  { group: "board", verb: "tidy", script: "board/board-tidy.ts", context: ["repo", "run"], usage: "orch board tidy [propose <파일> | pick <번호,...|none> | undo]" },
  { group: "board", verb: "release", script: "board/board-release.ts", context: ["repo"], legacy: { name: "board-release", flags: [] }, usage: "orch board release --pr <N>" },
  { group: "board", verb: "follow", script: "board/board-follow.ts", context: ["repo", "run"], usage: "orch board follow [--dry-run] [--since <커밋>]" },
  { group: "board", verb: "events", script: "board/board-events.ts", context: ["repo", "run"], usage: "orch board events [--json]" },
  { group: "board", verb: "auto-check", script: "board/auto-check.ts", context: ["repo", "run"], usage: "orch board auto-check <항목>" },
  // config. 인자는 명령이 직접 풀어 -1 같은 값도 위치 인자로 받는다.
  ...[
    ["show", "[--all] [<절>|<절.키>]"],
    ["get", "<경로>"],
    ["set", "<경로> <값> [<경로> <값>...] [--json]"],
    ["unset", "<경로>..."],
  ].map(([verb, args]): Row => ({
    group: "config",
    verb,
    script: "config/orch-config.ts",
    prepend: [verb],
    context: ["repo"],
    usage: `orch config ${verb} ${args}`,
  })),
  // init. 저장소를 읽어 설정을 제안하고 확인 파일로 적용한다(docs/features/orch/orch-onboarding)
  { group: "init", verb: null, script: "init/orch-init.ts", context: ["repo"], legacy: null, usage: "orch init [--json] [--out <확인 파일>] | orch init --apply <확인 파일>" },
  // routing
  { group: "routing", verb: "models", script: "routing/routing-models.ts", context: [], usage: "orch routing models [--grades] [--limits] [--prices] [--json]" },
  {
    group: "routing",
    verb: "report",
    script: "routing/routing-report.ts",
    context: ["repo"],
    usage: "orch routing report [--repo DIR]... [--since YYYY-MM-DD] [--by-size | --compare] [--json | --full]",
  },
  { group: "dashboard", verb: null, script: "dashboard/orch-dashboard.ts", context: [], legacy: null, usage: "orch dashboard [--port N]" },
  { group: "routing", verb: "tasks", script: "routing/routing-tasks.ts", context: ["repo"], usage: "orch routing tasks [--repo DIR]... [--since YYYY-MM-DD] [--json]" },
  { group: "routing", verb: "recommend", script: "routing/routing-recommend.ts", context: [], usage: "orch routing recommend --row <행> [--json]" },
  // relay. 사람 없는 원격 인스턴스와 맥 사이의 질문 전달(docs/features/orch/instance-distribution/design.md 「질문 전달(PR4)」)
  {
    group: "relay",
    verb: "ask",
    script: "relay/orch-relay.ts",
    prepend: ["ask"],
    positional: { flag: "--item", repeat: false, what: "항목" },
    context: ["repo", "run"],
    required: [],
    runFrom: "run-current",
    usage:
      "orch relay ask <항목> [--kind decision|confirm] (--question <글> | --question-file <파일>) [--dispatch <d> --message <질문 id>] | orch relay ask <항목> --fallback | orch relay ask --revise <번호> --question <글>",
  },
  {
    group: "relay",
    verb: "close",
    script: "relay/orch-relay.ts",
    prepend: ["close"],
    positional: { flag: "--id", repeat: false, required: true, what: "질문 번호" },
    context: ["repo", "run"],
    required: [],
    usage: "orch relay close <번호> [--by session|worker] (--answer <글> | --answer-file <파일>)",
  },
  {
    group: "relay",
    verb: "answer",
    script: "relay/orch-relay.ts",
    prepend: ["answer"],
    positional: { flag: "--id", repeat: false, required: true, what: "질문 번호" },
    context: ["repo", "run"],
    required: [],
    usage: "orch relay answer <번호> (--answer <글> | --answer-file <파일>) [--followup] [--via chat|card]",
  },
  {
    group: "relay",
    verb: "show",
    script: "relay/orch-relay.ts",
    prepend: ["show"],
    positional: { flag: "--id", repeat: false, required: true, what: "질문 번호" },
    context: ["repo", "run"],
    required: [],
    usage: "orch relay show <번호> [--delivered]",
  },
  { group: "relay", verb: "status", script: "relay/orch-relay.ts", prepend: ["status"], context: ["repo", "run"], required: [], usage: "orch relay status" },
  // request. 보낸 Run 과 답한 Run 은 지금 코디네이터의 Run 이다. send 는 Run 이 없는 세션도 보낼 수 있다(답 알림만 없다)
  {
    group: "request",
    verb: "send",
    script: "request/orch-request.ts",
    prepend: ["send"],
    context: ["repo", "run"],
    required: [],
    runFrom: "run-current",
    legacy: null,
    skip: (a) => (hasRequestJsonArgs(a) ? ["repo", "run"] : []),
    usage: "orch request send --to <경로 또는 이름> --title <제목> (--body <글> | --body-file <파일>) [--notice | --delivery-id <ID> --repo <원본> [--run <Run>] --json]",
  },
  { group: "request", verb: "receiver", script: "request/orch-request.ts", prepend: ["receiver"], usage: "orch request receiver --to <경로 또는 이름> --repo <원본> [--json]" },
  {
    group: "request",
    verb: "get",
    script: "request/orch-request.ts",
    prepend: ["get"],
    usage: "orch request get --repo <저장소> --id <번호> --json | orch request get --to <대상> --repo <원본> [--run <Run>] (--id <번호> | --delivery-id <ID>) [--after-version <버전>] --json",
  },
  ...[
    ["propose-scope", "--to <대상> --repo <원본> [--run <Run>] --proposal-id <ID> --scope-version <버전> --body-file <파일> --json"],
    ["answer-scope", "--repo <대상> --proposal-id <ID> --decision <accept|reject> --reason <이유> [--run <Run>] --json"],
    ["mark-scope-applied", "--repo <대상> --scope-version <버전>"],
  ].map(([verb, flags]): Row => ({
    group: "request",
    verb,
    script: "request/orch-request.ts",
    prepend: [verb],
    positional: { flag: "--id", repeat: false, required: true, what: "요청 번호" },
    usage: `orch request ${verb} <번호> ${flags}`,
  })),
  ...(["accept", "hold", "reject", "done", "fail"] as const).map((verb): Row => ({
    group: "request",
    verb,
    script: "request/orch-request.ts",
    prepend: [verb],
    positional: { flag: "--id", repeat: false, required: true, what: "요청 번호" },
    context: ["repo", "run"],
    runFrom: "run-current",
    legacy: null,
    usage: `orch request ${verb} <번호>${verb === "accept" || verb === "done" ? " [--reason <이유>]" : " --reason <이유>"}${verb === "done" || verb === "fail" ? " [--scope-version <버전>] [--result-file <JSON>] [--knowledge <후보 id> | --no-knowledge <이유>] [--json]" : ""}`,
  })),
  { group: "request", verb: "list", script: "request/orch-request.ts", prepend: ["list"], context: ["repo", "run"], legacy: null, usage: "orch request list [--open]" },
  // feedback
  ...["list", "add", "set", "migrate", "collect", "notify"].map((verb): Row => ({
    group: "feedback",
    verb,
    script: "feedback/feedback-candidates.ts",
    prepend: [verb],
    context: verb === "collect" || verb === "notify" ? [] : ["repo"],
    legacy: { name: "feedback-candidates", flags: [verb] },
    usage: `orch feedback ${verb}`,
  })),
  // followup. 배포 뒤 할 일 목록(lib/advance/followups.ts)
  { group: "followup", verb: "list", script: "followup/orch-followup.ts", prepend: ["list"], context: ["repo", "run"], legacy: null, usage: "orch followup list [--all]" },
  { group: "followup", verb: "done", script: "followup/orch-followup.ts", prepend: ["done"], context: ["repo", "run"], legacy: null, usage: "orch followup done <PR> [--note <글>] [--no-finish]" },
  // study
  ...(["list", "add", "set", "migrate"] as const).map((verb): Row => ({
    group: "study",
    verb,
    script: "study/study-candidates.ts",
    prepend: [verb],
    context: ["repo"],
    legacy: { name: "study-candidates", flags: [verb] },
    usage: `orch study ${verb}`,
  })),
  // night. 밤사이 기록(lib/records/night-log.ts). 옛 이름이 없는 새 명령이다
  { group: "night", verb: "add", script: "night/night-log.ts", prepend: ["add"], context: ["repo"], legacy: null, usage: "orch night add --section decided|handled|ask --text <한 줄>" },
  { group: "night", verb: "check", script: "night/night-log.ts", prepend: ["check"], context: ["repo"], legacy: null, usage: "orch night check" },
  { group: "night", verb: "morning", script: "night/night-log.ts", prepend: ["morning"], context: ["repo", "run"], runFrom: "run-current", legacy: null, usage: "orch night morning" },
  { group: "night", verb: "brief", script: "night/night-log.ts", prepend: ["brief"], context: ["repo"], legacy: null, usage: "orch night brief --file <JSON>" },
  // knowledge. 맥락 문서 저장소로 넘길 지식 후보(lib/records/knowledge.ts). 옛 이름이 없는 새 명령이다
  {
    group: "knowledge",
    verb: "add",
    script: "knowledge/knowledge-candidates.ts",
    prepend: ["add"],
    context: ["repo"],
    legacy: null,
    usage: "orch knowledge add --criteria-checked --layer <층> --topic <주제> --fact <사실> [--source <출처>] [--repo-doc <경로> | --fix <쪽 경로>]",
  },
  { group: "knowledge", verb: "list", script: "knowledge/knowledge-candidates.ts", prepend: ["list"], context: ["repo"], legacy: null, usage: "orch knowledge list [--open]" },
  {
    group: "knowledge",
    verb: "set",
    script: "knowledge/knowledge-candidates.ts",
    prepend: ["set"],
    context: ["repo"],
    legacy: null,
    usage: "orch knowledge set --id <id> --status 뺌|넘김 --note <글>",
  },
  { group: "knowledge", verb: "bundle", script: "knowledge/knowledge-candidates.ts", prepend: ["bundle"], context: ["repo"], legacy: null, usage: "orch knowledge bundle [--rebuild]" },
  {
    group: "knowledge",
    verb: "send",
    script: "knowledge/knowledge-candidates.ts",
    prepend: ["send"],
    context: ["repo", "run"],
    runFrom: "run-current",
    legacy: null,
    usage: "orch knowledge send --card <카드 id> --version <버전> [--chat] [--direct]",
  },
  {
    group: "knowledge",
    verb: "moved",
    script: "knowledge/knowledge-candidates.ts",
    prepend: ["moved"],
    context: ["repo"],
    legacy: null,
    usage: "orch knowledge moved --file <경로> (--id <후보 id>[,...] | --none <이유>)",
  },
  { group: "knowledge", verb: "harvest", script: "knowledge/knowledge-candidates.ts", prepend: ["harvest"], context: ["repo"], legacy: null, usage: "orch knowledge harvest" },
  { group: "knowledge", verb: "search", script: "knowledge/knowledge-candidates.ts", prepend: ["search"], context: ["repo"], legacy: null, usage: "orch knowledge search --topic <주제>" },
  {
    group: "knowledge",
    verb: "public",
    script: "knowledge/knowledge-candidates.ts",
    prepend: ["public"],
    context: ["repo"],
    legacy: null,
    usage: "orch knowledge public --bundle <묶음> (--version <원고 버전> --confirm <확인 근거> [--by <역할>] | --exclude <후보 id> --reason <이유> | --edit <공개 문서 경로> --file <본문 파일>)",
  },
  // test-times. 테스트 시간 기록(lib/records/test-times.ts). record 는 로컬 전체 실행기(scripts/run-tests.ts)가 부른다
  {
    group: "test-times",
    verb: "record",
    script: "test-times/orch-test-times.ts",
    prepend: ["record"],
    context: ["repo"],
    usage: "orch test-times record (--probe | --source local --summary <파일> [--machine <JSON>] | --source ci --run-id <ID> --summary <파일>… [--format run-tests|junit])",
  },
  { group: "test-times", verb: "top", script: "test-times/orch-test-times.ts", prepend: ["top"], context: ["repo"], usage: "orch test-times top [--limit N]" },
  { group: "test-times", verb: "check", script: "test-times/orch-test-times.ts", prepend: ["check"], context: ["repo"], usage: "orch test-times check" },
  // bench 는 `--` 뒤의 명령을 그대로 돌리고, orch 설정이 없는 저장소에서도 돌아 문맥을 채우지 않는다
  { group: "test-times", verb: "bench", script: "test-times/bench.ts", passthrough: true, usage: "orch test-times bench [--base REF] [--runs N] [--repo DIR] [--keep] [--no-slot] -- <명령>" },
  // distribute. 다른 인스턴스로 넘겨 둔 기능(lib/distribution/distribute.ts). 넘기기 자체는 상주 루프가 한다
  { group: "distribute", verb: "status", script: "distribute/distribute-status.ts", legacy: null, usage: "orch distribute status [--json]" },
  // spec
  { group: "spec", verb: "lint", script: "spec/spec-lint.ts", context: ["repo"], legacy: { name: "spec-lint", flags: [] }, usage: "orch spec lint" },
  {
    group: "spec",
    verb: "review",
    script: "spec/review-spec.ts",
    positional: { flag: "--pr", repeat: false, required: true, what: "PR 번호" },
    context: ["repo", "specs-dir"],
    usage: "orch spec review <PR> [--out <파일>] [--impl-agent claude|codex] [--review-worker] [--force]",
  },
  { group: "spec", verb: "migrate", script: "spec/spec-migrate.ts", usage: "orch spec migrate <지시서> [--permissions <허락 목록>] [--common <경로>] [--write]" },
  {
    group: "spec",
    verb: "common-migrate",
    script: "spec/common-migrate.ts",
    context: ["repo"],
    readOnly: (args) => !hasFlag(args, "apply"),
    usage: "orch spec common-migrate [--repo DIR] [--file FILE] [--apply --confirm <지문>]",
  },
  {
    group: "spec",
    verb: "sync-common",
    script: "spec/common-migrate.ts",
    context: ["repo"],
    usage: "orch spec sync-common (폐기됨)",
    retired: {
      since: "common-rules-from-skill",
      doc: "orch spec common-migrate --help",
      guidance: "공통 규칙은 띄울 때 스킬에서 바로 합친다. 저장소에 남은 사본은 orch spec common-migrate 로 정리한다.",
    },
  },
  { group: "spec", verb: "common-check", script: "spec/common-check.ts", readOnly: () => true, usage: "orch spec common-check [--repo DIR]" },
  { group: "fragments", verb: "sync", script: "fragments/sync.ts", usage: "orch fragments sync [--repo DIR] [--apply]" },
  { group: "spec", verb: "line", script: "spec/spec-line.ts", legacy: { name: "spec-line", flags: [] }, usage: "orch spec line <지시서> [--require-permission]" },
  // doctor. Run 은 문맥으로 채우지 않는다(스펙 DECISION23)
  { group: "doctor", verb: null, script: "doctor/orch-doctor.ts", context: ["repo"], legacy: { name: "orch-doctor", flags: [] }, usage: "orch doctor [--run <Run>] [--dry-run | --apply]" },
  {
    group: "doctor",
    verb: "migrate",
    script: "doctor/migrate-orch-dir.ts",
    legacy: { name: "migrate-orch-dir", flags: [] },
    usage: "orch doctor migrate (폐기됨)",
    retired: { since: "drop-omc-migrate", doc: "orch paths --help", guidance: "옛 위치(.omc, .claude)가 남았으면 orch paths check 가 알리는 자리로 직접 옮긴다." },
  },
  { group: "doctor", verb: "migrate-hooks", script: "doctor/migrate-hooks.ts", context: ["repo", "run"], legacy: null, usage: "orch doctor migrate-hooks [--apply]" },
  { group: "doctor", verb: "gh-usage", script: "doctor/gh-usage.ts", legacy: { name: "gh-usage", flags: [] }, usage: "orch doctor gh-usage" },
  { group: "doctor", verb: "install-cli", script: "doctor/install-cli.ts", legacy: null, usage: "orch doctor install-cli" },
  { group: "doctor", verb: "trust-hooks", script: "doctor/trust-hooks.ts", legacy: null, usage: "orch doctor trust-hooks [--dry-run] [--cwd <폴더>]" },
  // paths
  {
    group: "paths",
    verb: null,
    script: "paths/orch_paths.ts",
    context: ["repo"],
    legacy: { name: "orch_paths", flags: [] },
    usage: "orch paths <이름> | orch paths check | orch paths tmp | orch paths layout [revert|enable]",
  },
  // status. Run 은 문맥으로 채우지 않는다(스펙 DECISION22). 주지 않으면 루프에 등록된 Run 을 모두 본다
  { group: "status", verb: null, script: "status/orch-status.ts", context: ["repo"], legacy: null, usage: "orch status [--run <Run>]" },
  // 세션 마무리. Run 은 문맥에서 채우지 않는다. 부른 세션의 Run 만 끈다(session/session-wrapup.ts 머리 주석)
  { group: "session", verb: "wrapup", script: "session/session-wrapup.ts", context: ["repo"], legacy: null, usage: "orch session wrapup [--force]" },
  // ci. 저장소 문맥을 쓰지 않는다. 워크트리에서도 주 checkout 을 채워 지금 브랜치의 PR 과 worker 판별이 틀어진다(docs/features/merge/orch-ci-log/design.md)
  { group: "ci", verb: "log", script: "ci/ci-log.ts", usage: "orch ci log [<PR> | <job 주소>] [--job <job 번호>] [--rerun [--max-wait <초>]]" },
  // pr. worker 가 자기 PR 의 리뷰 스레드에 회신하고 해결한다. --repo 는 <owner>/<repo> 라 저장소 폴더 문맥을 채우지 않는다
  { group: "pr", verb: "reply", script: "pr/pr-reply.ts", usage: "orch pr reply --pr <N> <회신 map> [--resolve (--fix-commit <SHA> | --no-fix)] [--dry-run]" },
  // worktree. 검증 하위 에이전트의 워크트리(worktree/verify-worktree.ts). 정리는 cleanup sweep 이 맡는다
  { group: "work", verb: "on", script: "work/work-mode.ts", prepend: ["on"], context: ["repo"], legacy: null, usage: "orch work on [--until HH:MM]" },
  { group: "work", verb: "off", script: "work/work-mode.ts", prepend: ["off"], context: ["repo"], legacy: null, usage: "orch work off" },
  { group: "work", verb: "status", script: "work/work-mode.ts", prepend: ["status"], context: ["repo"], readOnly: () => true, legacy: null, usage: "orch work status [--json]" },
  { group: "worktree", verb: "verify-add", script: "worktree/verify-worktree.ts", prepend: ["add"], context: ["repo"], usage: "orch worktree verify-add --name <이름> --sha <커밋>" },
  { group: "worktree", verb: "verify-remove", script: "worktree/verify-worktree.ts", prepend: ["remove"], context: ["repo"], usage: "orch worktree verify-remove --name <이름>" },
  // 임시 워크트리(worktree/temp-worktree.ts). Run 은 부른 세션의 것만 채운다. 못 읽으면 비워 두고 만든다
  {
    group: "worktree",
    verb: "temp-add",
    script: "worktree/temp-worktree.ts",
    context: ["repo", "run"],
    runFrom: "run-current",
    usage: "orch worktree temp-add --name <이름> --sha <커밋> --for <PR 번호|dispatch id> --reason <용도>",
  },
  // slot
  { group: "slot", verb: "heavy", script: "slot/heavy-slot.ts", passthrough: true, legacy: { name: "heavy-slot", flags: [] }, usage: "orch slot heavy -- <명령>" },
  { group: "slot", verb: "mem", script: "slot/mem-gate.ts", passthrough: true, legacy: { name: "mem-gate", flags: [] }, usage: "orch slot mem -- <명령>" },
  { group: "slot", verb: "docker", script: "slot/docker-slot.ts", passthrough: true, usage: "orch slot docker [--min-disk <GB>] [--min-mem <GB>] [--wait <초>] -- <이미지 빌드 명령>" },
  // verification
  {
    group: "verification",
    verb: "request",
    script: "verification/orch-verification.ts",
    prepend: ["request"],
    context: ["repo"],
    usage: "orch verification request (<PR> | --branch <브랜치>) --reason <이유> [--assign <dispatch> | --assign-self]",
  },
  { group: "verification", verb: "status", script: "verification/orch-verification.ts", prepend: ["status"], context: ["repo"], usage: "orch verification status [<PR> | --branch <브랜치>] [--json]" },
  {
    group: "verification",
    verb: "result",
    script: "verification/orch-verification.ts",
    prepend: ["result"],
    context: ["repo"],
    usage: "orch verification result (<PR> | --branch <브랜치>) --commit <SHA> --verdict pass|fail --required all|missing --blocking none|found --evidence <근거>",
  },
  {
    group: "verification",
    verb: "cancel",
    script: "verification/orch-verification.ts",
    prepend: ["cancel"],
    context: ["repo"],
    usage: "orch verification cancel (<PR> | --branch <브랜치>) --cause wrong|unneeded --reason <이유>",
  },
]

export const COMMANDS: Command[] = ROWS.map((r) => ({
  prepend: [],
  positional: null,
  context: [],
  explicit: {},
  required: [],
  runFrom: "any",
  skip: none,
  forbid: [],
  allow: [],
  passthrough: false,
  readOnly: () => false,
  legacy: null,
  ...r,
  ...(r.group === "wait" || (r.group === "worker" && r.verb === "nudge") ? { retired: { since: "orca-wake", doc: "skills/orch/SKILL.md" } } : {}),
}))

export const GROUPS: string[] = [...new Set(COMMANDS.map((c) => c.group))]

export function isGroup(word: string | undefined): boolean {
  return word !== undefined && GROUPS.includes(word)
}

export function form(c: Command): string {
  return ["orch", c.group, ...(c.verb ? [c.verb] : [])].join(" ")
}

export function newForms(): string[] {
  return COMMANDS.map(form)
}

export function legacyNames(): string[] {
  return [...new Set(COMMANDS.flatMap((c) => (c.legacy ? [c.legacy.name] : [])))]
}

// 금지 플래그 판정. 정확히 같거나, 줄여 쓴 꼴이 금지 플래그의 접두면 금지다. allow 와 정확히 같으면 통과다
function forbidden(c: Command, args: string[]): string | null {
  for (const token of beforeDashes(args)) {
    if (!token.startsWith("--") || token.length === 2) continue
    const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token
    if (c.allow.includes(name)) continue
    const hit = c.forbid.find((f) => f === name || (name.length > 2 && f.startsWith(name)))
    if (hit) return hit
  }
  return null
}

export type Resolved = { command: Command; args: string[]; user: string[] }

// argv 는 묶음부터다(`['wait', '--ack', 'd1']`). user 는 사용자가 준 인자(묶음과 동작 뺀 것)다
// 묶음 뒤 낱말에서 동작 행을 고른다. 두 낱말 동작을 먼저 본다. 동작이 아니면 동작 없는 행이다
function matchRow(rows: Command[], rest: string[]): { command: Command; user: string[] } | null {
  const verbs = rows.filter((c) => c.verb !== null).sort((a, b) => (b.verb as string).split(" ").length - (a.verb as string).split(" ").length)
  for (const c of verbs) {
    const words = (c.verb as string).split(" ")
    if (words.every((w, i) => rest[i] === w)) return { command: c, user: rest.slice(words.length) }
  }
  const bare = rows.find((c) => c.verb === null)
  return bare ? { command: bare, user: rest } : null
}

// 동작 바로 뒤가 `--help` 나 `-h` 면 그 행과 남은 인자다. 위치 인자가 필수인 명령도 사용법 오류 없이 도움말에 이른다
export function helpRequest(argv: string[]): { command: Command; user: string[] } | null {
  const [group, ...rest] = argv
  const found = matchRow(
    COMMANDS.filter((c) => c.group === group),
    rest,
  )
  return found && (found.user[0] === "--help" || found.user[0] === "-h") ? found : null
}

// 묶음이나 두 낱말 동작의 앞 낱말 뒤에 도움말을 청했는가. prefix 가 null 이면 묶음 전체다. 진입점과 문서 검사(orch-doctor)가 같이 쓴다
export function groupHelp([group, first, second]: string[]): { prefix: string | null } | null {
  const asks = (word: string | undefined) => word === "--help" || word === "-h"
  const rows = COMMANDS.filter((c) => c.group === group)
  if (rows.length === 0) return null
  if (asks(first)) return { prefix: null }
  if (!asks(second) || rows.some((c) => c.verb === first) || !rows.some((c) => c.verb?.startsWith(`${first} `))) return null
  return { prefix: first }
}

export function resolveNew(argv: string[]): Resolved | { error: string; usage?: string } {
  const [group, ...rest] = argv
  const rows = COMMANDS.filter((c) => c.group === group)
  if (rows.length === 0) return { error: `모르는 묶음이다: ${group}` }
  const found = matchRow(rows, rest)
  if (!found) {
    const shown = rest[0] === undefined ? "동작이 없다" : `모르는 동작이다: ${rest[0]}`
    return {
      error: `${shown}. 쓸 수 있는 동작: ${rows
        .filter((c) => c.verb !== null && !c.retired)
        .map((c) => c.verb)
        .join(", ")}`,
    }
  }
  const { command, user } = found
  const hit = forbidden(command, user)
  if (hit) {
    const others = COMMANDS.filter((c) => c.script === command.script && c !== command).map(form)
    return { error: `${form(command)} 는 ${hit} 를 받지 않는다. 옛 모드 플래그 대신 동작을 쓴다${others.length ? `: ${others.join(", ")}` : ""}`, usage: command.usage }
  }
  let args = user
  if (command.positional) {
    // 위치 인자는 첫 옵션 앞의 낱말만이다. 진입점은 스크립트의 옵션 표를 몰라 옵션 값과 위치 인자를 가리지 못하기 때문이다
    const { flag, repeat } = command.positional
    let n = 0
    while (n < user.length && !user[n].startsWith("-") && (repeat || n < 1)) n++
    if (command.positional.required && n === 0 && !hasFlag(user, flag.slice(2))) {
      return { error: `${form(command)} 에 ${command.positional.what ?? "값"} 을 준다`, usage: command.usage }
    }
    args = [...user.slice(0, n).flatMap((v) => [flag, v]), ...user.slice(n)]
  }
  return { command, args: [...command.prepend, ...args], user }
}

// 옛 이름과 인자로 새 꼴 안내를 만든다. 인자는 바꾸지 않는다. 그 이름의 행이 없으면 null 이다
export function resolveLegacy(name: string, args: string[]): { command: Command; hint: string } | null {
  const bare = name.endsWith(".ts") ? name.slice(0, -3) : name.endsWith(".py") ? name.slice(0, -3) : name
  const rows = COMMANDS.filter((c) => c.legacy?.name === bare)
  if (rows.length === 0) return null
  const head = beforeDashes(args)
  const matches = rows.filter((c) => (c.legacy as { flags: string[] }).flags.every((f) => (f.startsWith("--") ? head.some((a) => a === f || a.startsWith(`${f}=`)) : head[0] === f)))
  if (matches.length === 0) return null
  const best = matches.sort((a, b) => (b.legacy as { flags: string[] }).flags.length - (a.legacy as { flags: string[] }).flags.length)[0]
  return { command: best, hint: form(best) }
}

// 이 번들의 스크립트 폴더(skills/orch/scripts). 진입 스크립트는 그 아래 `<묶음>/` 에 있다(스펙 DECISION6)
export const SCRIPTS_DIR = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "")

function rowOf(name: string): Command | undefined {
  const bare = name.endsWith(".ts") ? name.slice(0, -3) : name
  return COMMANDS.find((c) => c.legacy?.name === bare || c.script === `${bare}.ts` || c.script.endsWith(`/${bare}.ts`))
}

// 스크립트끼리 부를 때 쓰는 경로. 옛 이름이나 파일 이름(`merge_queue`, `merge_queue.ts`)을 이 번들의 절대경로로 푼다.
// 파일이 있는지는 보지 않는다. 표에 없는 이름은 부르는 쪽의 잘못이라 던진다
export function scriptPath(name: string): string {
  const row = rowOf(name)
  if (!row) throw new Error(`명령 표에 없는 스크립트다: ${name}`)
  return join(SCRIPTS_DIR, row.script)
}

// 옛 이름이나 스크립트 파일 이름을 dir(고른 번들의 스크립트 폴더) 아래 파일 경로로 푼다. 명령 표의 경로(`<묶음>/<파일>`)를 먼저 보고,
// 없으면 dir 바로 아래 같은 이름(표에 없는 스크립트, 폴더 이동 전 배치의 체크아웃)을 본다. 둘 다 없으면 null 이다
export function scriptIn(dir: string, name: string): string | null {
  const bare = name.endsWith(".ts") ? name.slice(0, -3) : name
  const row = rowOf(bare)
  const files = [...(row ? [join(dir, row.script)] : []), join(dir, `${bare}.ts`)]
  return files.find((f) => existsSync(f)) ?? null
}

// 도움말의 한 줄. 없어진 명령은 옛 옵션 대신 없어졌다는 표시만 낸다
function usageLine(c: Command): string {
  return `  ${c.retired ? `${form(c)} (폐기됨)` : c.usage}`
}

// 사람이 읽는 사용법. 묶음을 주면 그 묶음만 낸다
export function helpText(group?: string, lead?: string): string {
  const rows = group ? COMMANDS.filter((c) => c.group === group && (!lead || c.verb === lead || c.verb?.startsWith(lead + " "))) : COMMANDS
  const lines = group
    ? [`사용법: orch ${group}${lead ? " " + lead : ""} <동작> [인자]`, "", ...rows.map(usageLine)]
    : [
        "사용법: orch <묶음> <동작> [인자]",
        "",
        "저장소(--repo), Run(--run), 지시서 폴더(--specs-dir)는 주지 않으면 작업 폴더와 코디네이터 터미널에서 읽는다.",
        "기본 출력은 판정 줄이다. --full 을 주면 스크립트의 지금 출력을 낸다.",
        "옛 꼴 `orch.ts <스크립트 이름> [인자]` 와 `orch.ts --path [이름]` 도 받는다.",
        "",
        ...GROUPS.flatMap((g) => [`${g}:`, ...COMMANDS.filter((c) => c.group === g).map(usageLine)]),
      ]
  return `${lines.join("\n")}\n`
}

// 플러그인 루트 실행기(bin/orch)의 둘째 줄 표지. install-cli 와 doctor 도 같은 글자로 가린다
export const LAUNCHER_MARK = "fos-skills orch launcher"
const ENTRY = fileURLToPath(new URL("../../bin/orch.ts", import.meta.url))
const words = new Map<string, string>()

// PATH 의 첫 orch 파일이 표지 있는 실행기인가
export function launcherOnPath(pathValue: string | undefined = process.env.PATH): string | null {
  for (const dir of (pathValue ?? "").split(delimiter)) {
    if (!dir) continue
    const file = join(dir, "orch")
    try {
      if (!statSync(file).isFile()) continue
    } catch {
      continue
    }
    try {
      return readFileSync(file, "utf8").slice(0, 400).includes(LAUNCHER_MARK) ? file : null
    } catch {
      return null
    }
  }
  return null
}

// 안내 줄과 NEXT_WAIT 의 앞 낱말. PATH 의 첫 orch 가 표지 있는 실행기면 `orch`, 아니면 진입점 절대경로(셸 따옴표)다.
// 같은 PATH 값에는 프로세스 안에서 한 번만 훑는다. 테스트는 PATH 를 고정한다
export function orchWord(pathValue: string | undefined = process.env.PATH): string {
  const key = pathValue ?? ""
  let word = words.get(key)
  if (word === undefined) {
    word = launcherOnPath(pathValue) ? "orch" : shQuote(ENTRY)
    words.set(key, word)
  }
  return word
}

// 같은 프로세스에서 진입점 main 을 여러 번 부르는 테스트가 호출마다 부른다. 호출 사이에 PATH 의 실행기가 바뀐다
export function forgetOrchWords(): void {
  words.clear()
}
