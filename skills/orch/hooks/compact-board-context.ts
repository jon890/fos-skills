// 압축 뒤 복원 목록. 코디네이터 터미널의 SessionStart(compact)에서 주 checkout 의 보드, 보드 승인, 미답변 메시지를 모은다.
// 두 자식을 동시에 띄운다. --collect 가 기존 절을, --collect-events 가 「보드에 반영 안 된 사건」 절(lib/board/board-events.ts)을 계산한다.
// 전체 예산은 READ_BUDGET_MS(6초), 사건 쪽은 그 안의 EVENTS_BUDGET_MS(4초)다. 사건 쪽이 늦거나 실패하면 그 절만 빠지고 나머지는 그대로 보인다.
// --collect 자식은 끝에 「지식 점검」 절을 더한다. 압축 전 대화 기록 위치(압축 직전 훅 compact-transcript-mark.ts 가 남긴
// store/notes/compact/<세션 id>.json, 없으면 직후 훅 입력의 transcript_path), 출처 꼴 예, 옮기지 않은 지식 파일을 보인다.
// 부모가 훅 입력의 session_id, transcript_path 를 --session, --transcript 인자로 넘긴다. 코디네이터 Run 이 확인되면 이 절은 늘 나와,
// 보드 파일이 없거나 깨져도 보드 절만 빠진다. 근거는 docs/features/knowledge/knowledge-harvest/design.md 의 「압축 직전 기록과 직후 안내」 다.
// 훅은 보드와 상태 파일을 쓰지 않는다.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { openPrRowTexts, stepRows, waitReasons } from "../../../extensions/work-board/hooks/register.js"
import { parseStepMark } from "../../../extensions/work-board/hooks/step-marks.js"
import { sortBoardItems } from "../../../modules/work-board/priority.ts"
import { prNumbers, type BoardItem } from "../scripts/core/board.ts"
import { boardWorkerRows } from "../scripts/core/board-workers.ts"
import { subjectOf } from "../scripts/core/message-fields.ts"
import { brief } from "../scripts/core/questions.ts"
import { isObject } from "../scripts/core/json.ts"
import { readApprovals } from "../scripts/lib/board/approvals.ts"
import { readBoard } from "../scripts/lib/board/board.ts"
import { boardPath } from "../scripts/lib/board/board-file.ts"
import { mainCheckout } from "../scripts/lib/git.ts"
import { limitStateWait } from "../scripts/lib/state-layout.ts"
import { orcaJson } from "../scripts/lib/orca.ts"
import { runAsync } from "../scripts/lib/proc.ts"
import { snapshot } from "../scripts/lib/coordinator/questions.ts"
import { workerRows } from "../scripts/lib/worker/workers.ts"
import { completionMessages } from "../scripts/loop/completion-watch.ts"
import { eventLines, unreflectedEvents } from "../scripts/lib/board/board-events.ts"
import { overdueTechnicalQuestions } from "../scripts/loop/steps/unanswered.ts"
import { KNOWLEDGE_CRITERIA, SOURCE_EXAMPLE, UNMOVED_PREFIX } from "../scripts/core/knowledge-harvest.ts"
import { readCompactMark, unmovedKnowledgeFilesOf } from "../scripts/lib/records/knowledge-harvest.ts"

const LIST_LIMIT = 6
const READ_BUDGET_MS = 6_000
const EVENTS_BUDGET_MS = 4_000
const HEADING = "압축 직후 foreman 상태"
const EVENTS_HEADING = "보드에 반영 안 된 사건"
const KNOWLEDGE_HEADING = "지식 점검"

// 직후 훅 입력에서 자식에 넘기는 값
export type CompactHint = { session: string | null; transcript: string | null }

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

// 「지식 점검」 절. 읽기 실패는 그 줄 안에서만 알린다
function knowledgeLines(repo: string, hint: CompactHint): string[] {
  const mark = hint.session ? readCompactMark(repo, hint.session) : null
  const transcript = mark ? `${mark.transcript_path}${mark.size === null ? "" : ` (압축 때 ${mark.size} 바이트까지)`}` : (hint.transcript ?? "찾지 못했다")
  let files: string[]
  try {
    files = unmovedKnowledgeFilesOf(repo).map((file) => `- ${UNMOVED_PREFIX}${file}`)
  } catch (error) {
    files = [`- ${UNMOVED_PREFIX}확인 실패: ${oneLine(error instanceof Error ? error.message : String(error))}`]
  }
  return [
    KNOWLEDGE_HEADING,
    `- 압축 전 대화에서 ${KNOWLEDGE_CRITERIA}을 놓쳤으면 orch knowledge add --criteria-checked 로 적는다`,
    `- 압축 전 대화 기록: ${transcript}`,
    `- 출처 꼴 예: ${SOURCE_EXAMPLE}`,
    ...files,
  ]
}

function coordinatorRun(handle: string): string | null {
  type Run = { id?: unknown; coordinator_handle?: unknown }
  const current = orcaJson<{ run?: Run | null; runId?: unknown }>(["orchestration", "run-current"])
  if (!current.ok) return null
  const run = current.data?.run?.id ?? current.data?.runId
  if (typeof run !== "string" || !run) return null
  const currentHandle = current.data?.run?.coordinator_handle
  if (currentHandle !== undefined) return currentHandle === handle ? run : null
  const shown = orcaJson<{ run?: Run }>(["orchestration", "run-show", "--id", run])
  return shown.ok && shown.data?.run?.id === run && shown.data.run.coordinator_handle === handle ? run : null
}

function limited<T>(items: T[], max: number, render: (item: T) => string, more = ""): string[] {
  const lines = items.slice(0, max).map(render)
  if (items.length > max) lines.push(`${items.length - max}개 더${more ? `, ${more}` : ""}`)
  return lines
}

function boardLine(item: BoardItem): string {
  const rows = stepRows(item) as { text: string; step: boolean; state: string }[]
  // PR 줄이 있는 항목은 끝나지 않은 PR 줄을 화면과 같은 글로 함께 낸다
  const steps = [...rows.filter((row) => row.step && row.state !== "done").map((row) => row.text), ...(openPrRowTexts(item) as string[])]
  const conditions = steps.flatMap((step) => {
    const mark = parseStepMark(step)
    return mark?.condition ? [mark.condition] : []
  })
  if (item.status === "wait") conditions.push(...(waitReasons(item) as string[]).filter((reason) => !steps.includes(reason)))
  if (item.status === "wait" && !conditions.length && steps.length) conditions.push(steps[0])
  const prs = prNumbers(item.pr)
  const linked = boardWorkerRows(item)
  const workers = linked.map((worker) => {
    if (worker.pr) prs.add(String(worker.pr))
    return brief([worker.role, worker.worktree, worker.dispatch, worker.status].filter(Boolean).join(" "))
  })
  if (!Array.isArray(item.workers) && item.worktree) workers.push(brief(item.worktree))
  const summarize = (entries: string[], max: number) => limited(entries, max, (entry) => Array.from(brief(entry)).slice(0, 100).join("")).join(" / ")
  return [
    `- ${brief(item.id)} [${item.status}] ${brief(item.title)}`,
    `  남은 단계: ${summarize(steps, 3) || "없음"}`,
    ...(conditions.length || item.status === "wait" ? [`  대기 조건: ${summarize([...new Set(conditions)], 2) || "기록 없음"}`] : []),
    `  PR: ${
      summarize(
        [...prs].map((pr) => `#${pr}`),
        3,
      ) || "없음"
    } · worker: ${summarize(workers, 2) || "없음"}`,
  ].join("\n")
}

function collect(cwd: string, handle: string, hint: CompactHint): string {
  const run = coordinatorRun(handle)
  if (!run) return ""
  const repo = mainCheckout(cwd)
  const sections: string[] = []
  // 보드 파일이 없거나 깨졌으면 보드 절만 빼고 나머지 절은 그대로 낸다
  try {
    const items = readBoard(boardPath(repo))
    if (!items.some((item) => !isObject(item) || typeof item.id !== "string" || typeof item.status !== "string")) {
      const board = sortBoardItems(items.filter((item) => item.status === "doing" || item.status === "wait"))
      // 진행 중은 모두 보이고 대기는 남는 자리만 보인다
      const shown = Math.max(LIST_LIMIT, board.filter((item) => item.status === "doing").length)
      if (board.length) sections.push("진행 중인 보드 항목", ...limited(board, shown, boardLine, "`orch board list`"))
    }
  } catch {
    /* 보드를 읽지 못해도 승인, 질문, 지식 절은 낸다. */
  }

  try {
    const approvals = readApprovals(repo)
      .entries.filter((entry) => entry.run === run && entry.state === "open")
      .sort((a, b) => a.version - b.version)
    if (approvals.length)
      sections.push("대기 중인 보드 승인", ...limited(approvals, LIST_LIMIT, (entry) => `- ${brief(entry.id)} v${entry.version} [${entry.kind}] ${brief(entry.title)}`, "`orch board approval list`"))
  } catch {
    /* 보드와 질문은 여전히 읽을 수 있다. */
  }

  try {
    const rows = workerRows(run)
    if (rows.ok) {
      const { pending } = snapshot(run, { rows, done: completionMessages(run), refreshClosed: false })
      const questions = overdueTechnicalQuestions(pending).sort((a, b) => String(a.id).localeCompare(String(b.id)))
      if (questions.length)
        sections.push(
          "미답변 메시지 (UNANSWERED)",
          ...limited(questions, LIST_LIMIT, (question) => `- ${brief(question.id)} ${brief(question.body) || brief(subjectOf(question))}`, "`orca orchestration check --all --full`"),
        )
    }
  } catch {
    /* 답변 여부를 확인할 수 없으면 질문을 싣지 않는다. */
  }

  sections.push(...knowledgeLines(repo, hint))
  return [HEADING, ...sections].join("\n")
}

// 「보드에 반영 안 된 사건」 절. 예산을 넘기면 던져 이 자식이 0 이 아닌 코드로 끝난다
function collectEvents(cwd: string, handle: string): string {
  const started = Date.now()
  const run = coordinatorRun(handle)
  if (!run) return ""
  const events = unreflectedEvents(cwd, { messages: () => completionMessages(run), deadline: started + EVENTS_BUDGET_MS - 500 })
  return events.length ? [EVENTS_HEADING, ...eventLines(events, LIST_LIMIT)].join("\n") : ""
}

// 사건 절을 복원 목록 맨 앞(머리 줄 바로 뒤)에 둔다
function merged(base: string, events: string): string {
  if (!events) return base
  if (!base) return `${HEADING}\n${events}`
  return base.startsWith(`${HEADING}\n`) ? `${HEADING}\n${events}\n${base.slice(HEADING.length + 1)}` : `${HEADING}\n${events}\n${base}`
}

// 자식 인자의 --session, --transcript 값
function hintOf(args: readonly string[]): CompactHint {
  const value = (name: string) => {
    const at = args.indexOf(name)
    return at >= 0 && typeof args[at + 1] === "string" && args[at + 1] !== "" ? args[at + 1] : null
  }
  return { session: value("--session"), transcript: value("--transcript") }
}

// 자식 모드의 절이다. --collect 는 기존 절과 지식 절, --collect-events 는 사건 절이다. 사건 절은 예산을 넘기면 던진다.
// args 는 모드 뒤 인자(--session <id>, --transcript <경로>)다
export function section(mode: string, cwd: string, handle: string, args: readonly string[] = []): string {
  if (mode === "--collect") return collect(cwd, handle, hintOf(args))
  if (mode === "--collect-events") return collectEvents(cwd, handle)
  throw new Error(`모르는 모드: ${mode}`)
}

// 훅 입력이 압축 뒤 SessionStart 면 두 자식을 동시에 띄워 모은 복원 목록을 훅 출력 JSON 한 줄로 낸다. 아니면 빈 글이다
export async function hookOutput(input: unknown): Promise<string> {
  const event = input as { hook_event_name?: unknown; source?: unknown; cwd?: unknown; session_id?: unknown; transcript_path?: unknown } | null
  if (event?.hook_event_name !== "SessionStart" || event.source !== "compact" || typeof event.cwd !== "string") return ""
  const cwd = event.cwd
  const hint = [
    ...(typeof event.session_id === "string" && event.session_id ? ["--session", event.session_id] : []),
    ...(typeof event.transcript_path === "string" && event.transcript_path ? ["--transcript", event.transcript_path] : []),
  ]
  // 동기 파일 읽기와 여러 CLI 조회를 한 프로세스 그룹으로 묶어 훅 종료 전에 끊는다.
  const child = (mode: string, timeoutMs: number, args: string[] = []) =>
    runAsync([process.execPath, fileURLToPath(import.meta.url), mode, ...args], {
      cwd,
      group: true,
      timeoutMs,
      maxBuffer: 1024 * 1024,
    }).then(
      (result) => (result.code === 0 ? result.stdout : ""),
      () => "",
    )
  const [base, events] = await Promise.all([child("--collect", READ_BUDGET_MS, hint), child("--collect-events", EVENTS_BUDGET_MS)])
  const context = merged(base, events)
  return context ? JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }) + "\n" : ""
}

// 터미널 handle 이 없는 세션(사람의 셸)은 아무것도 내지 않는다. 복구 문맥을 읽지 못해도 세션 시작을 계속하도록 늘 0 이다.
// readInput 은 훅 입력(stdin)을 읽는다. 테스트가 입력 글을 바로 준다
export async function main(argv: string[], readInput: () => string = () => readFileSync(0, "utf8")): Promise<number> {
  try {
    const handle = process.env.ORCA_TERMINAL_HANDLE
    if (handle && (argv[0] === "--collect" || argv[0] === "--collect-events")) process.stdout.write(section(argv[0], process.cwd(), handle, argv.slice(1)))
    else if (handle) process.stdout.write(await hookOutput(JSON.parse(readInput())))
  } catch {
    /* 복구 문맥을 읽지 못해도 세션 시작을 계속한다. */
  }
  return 0
}

// 직접 실행할 때만 돈다. 테스트는 main 과 hookOutput 을 import 해 부른다
if (import.meta.main) {
  limitStateWait()
  await main(process.argv.slice(2))
}
