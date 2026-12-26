// SessionStart(startup, resume)와 UserPromptSubmit: 처리하지 않은 밤사이 기록이 있으면 orch night morning 을 먼저 돌리라는 한 줄을 세션 문맥에 넣는다.
// 설계: docs/features/orch/orch-folder-roles/design.md 「훅」. 카드를 올리거나 파일을 옮기지 않고 Orca 를 부르지 않는다. 파일만 읽는다(lib/records/night-log.ts).
//
// 알리는 단위(설계 DECISION9):
//   SessionStart        처리할 기록이 있으면 늘 알린다. claude --resume 은 세션 id 를 그대로 쓰므로 이어 연 세션도 여기서 다시 안내받는다
//   UserPromptSubmit    세션 id 와 nightDate(now)마다 한 번. 그날 세션 시작에서 이미 알린 세션은 입력에서 다시 알리지 않는다. 밤새 켜진 세션의 06시 뒤 첫 입력이 여기 해당한다.
//                       알린 표시는 <orch>/store/notes/night-log-hook/<세션 id> 빈 파일의 수정 시각이다. 정기 정리가 state_days 로 옮긴다
//   깨진 기록만 남았을 때  진행 표시의 notifiedOn 이 오늘(nightDate)이 아닐 때만 알리고 notifiedOn 을 오늘로 바꾼다
// 지식 묶음: 처리할 기록이 없어도 지식 묶음 단계가 할 일이 있으면(lib/records/knowledge-due.ts 의 bundleDue) 같은 단위로 orch night morning 을 안내한다.
// 보드 정리: 오늘 보드를 정리하지 않았으면 orch board tidy 를 안내한다(docs/features/board/board-morning-tidy/design.md). 위 안내와 표시 파일을 따로 둔다.
//   UserPromptSubmit 에서만 세션 id 와 nightDate(now)마다 한 번이다. 표시는 <orch>/store/notes/board-tidy-hook/<세션 id> 다.
//   사람이 치지 않은 입력(automaticPrompt)은 건너뛰고 표시도 남기지 않아, 그 뒤 사람의 첫 입력에서 안내한다. 사람 없는 원격 인스턴스는 어느 입력에서나 안내한다.
// 아무것도 하지 않는 때: cwd 가 주 checkout 이 아니다(worker 는 워크트리에서 돈다), 사람 없는 원격 인스턴스다(machine.unattended. 보드 정리 안내는 예외다),
//   처리할 기록도 지식 묶음 할 일도 정리할 보드도 없다. 어떤 실패도 세션 시작과 입력을 막지 않는다.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, utimesSync } from "node:fs"
import { dirname } from "node:path"
import { git, mainCheckout } from "../scripts/lib/git.ts"
import { real } from "../scripts/lib/fs.ts"
import { boardOwner, boardPath } from "../scripts/lib/board/board-file.ts"
import { tidiedToday } from "../scripts/lib/board/tidy-state.ts"
import { markClaudeSession } from "../scripts/lib/machine/session-version.ts"
import { unattended } from "../scripts/lib/machine/machine-config.ts"
import { bundleDue } from "../scripts/lib/records/knowledge-due.ts"
import { dueRecords, nightDate, nightDir, withProgress } from "../scripts/lib/records/night-log.ts"
import { limitStateWait, stateFile } from "../scripts/lib/state-layout.ts"

type Input = { hook_event_name?: unknown; cwd?: unknown; session_id?: unknown; prompt?: unknown }

export const MORNING_NOTICE = "처리하지 않은 밤사이 기록이 있다. orch night morning 을 먼저 돌리고 출력 줄의 `다음:` 대로 보고한다"
export const KNOWLEDGE_NOTICE = "아침 지식 묶음 할 일이 있다. orch night morning 을 먼저 돌리고 출력 줄의 `다음:` 대로 보고한다"
export const TIDY_NOTICE =
  "오늘 보드를 아직 정리하지 않았다. 이 세션이 이 저장소의 메인 코디네이터면 첫 작업 전에 orch board tidy 를 한 번 돌리고 바뀐 항목을 짧게 알린다. 묶을 후보가 나오면 비슷한 작업만 propose 로 제안해 사용자에게 한 번에 묻는다"

// 사람이 치지 않았는데 사용자 입력 훅으로 들어오는 글의 머리. Orca 의 알림 문구, 하위 에이전트의 완료 알림, 다른 세션과 시스템이 보낸 글이다.
// 훅 입력에는 출처 칸이 없어 글의 머리로만 구별한다. 예약 작업은 저장한 프롬프트가 그대로 들어와 구별하지 못한다
const AUTOMATIC =
  /^(?:\[[^\]\n]*\]\s*)?(?:You have \d+ orchestration messages?\b|Another Claude session sent a message:|<(?:local-command-caveat|task-notification|cross-session-message|agent-message|teammate-message|system-reminder|system-note|wake|relay)\b)|^\[SYSTEM NOTIFICATION/

export function automaticPrompt(prompt: unknown): boolean {
  return typeof prompt === "string" && AUTOMATIC.test(prompt.trimStart())
}

// 주 checkout 이면 그 경로, 워크트리나 git 밖이면 null
function mainRepo(cwd: string): string | null {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])
  if (top.code !== 0) return null
  const main = mainCheckout(cwd)
  return real(top.stdout.trim()) === real(main) ? main : null
}

// 이 세션이 오늘(nightDate) 이미 입력 안내를 받았는지 보고, 아니면 표시를 남긴다
function firstPromptToday(repo: string, session: string, now: Date, folder: "night-log-hook" | "board-tidy-hook" = "night-log-hook"): boolean {
  if (!/^[A-Za-z0-9._-]+$/.test(session)) return true
  return stateFile(repo, folder, session).write((marker) => {
    const shown = statSync(marker, { throwIfNoEntry: false })
    if (shown && nightDate(shown.mtime) === nightDate(now)) return false
    mkdirSync(dirname(marker), { recursive: true })
    closeSync(openSync(marker, "a"))
    utimesSync(marker, now, now)
    return true
  })
}

export function nightNotice(input: Input, now = new Date()): string | null {
  const event = input.hook_event_name
  if (event !== "SessionStart" && event !== "UserPromptSubmit") return null
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd()
  const repo = mainRepo(cwd)
  if (!repo || unattended()) return null
  const due = existsSync(nightDir(repo)) ? dueRecords(repo, now) : { ok: [], broken: [] }
  const knowledge = bundleDue(repo, now)
  if (!due.ok.length && !due.broken.length && !knowledge) return null
  const today = nightDate(now)
  if (!due.ok.length && !knowledge) {
    // 깨진 기록만 남았다. 하루 한 번 알린다
    const told = withProgress(
      repo,
      (io) => {
        const progress = io.read()
        if (progress.notifiedOn === today) return true
        io.write({ ...progress, notifiedOn: today })
        return false
      },
      3_000,
    )
    if (told) return null
    return brokenNotice(due.broken)
  }
  // 세션 시작은 늘 알리고 그 세션의 표시도 남겨, 같은 날 그 세션의 첫 입력에 안내가 겹치지 않게 한다
  const session = typeof input.session_id === "string" ? input.session_id : ""
  const first = session ? firstPromptToday(repo, session, now) : true
  if (event === "UserPromptSubmit" && !first) return null
  const dates = due.ok.map((r) => r.date).join(", ")
  return [...(due.ok.length ? [`${MORNING_NOTICE}. 처리할 기록 날짜: ${dates}`] : []), ...(knowledge ? [KNOWLEDGE_NOTICE] : []), ...(due.broken.length ? [brokenNotice(due.broken)] : [])].join("\n")
}

function brokenNotice(broken: Array<{ path: string; reason: string }>): string {
  return ["읽지 못한 밤사이 기록이 있다. 고친 뒤 orch night morning 을 돌린다", ...broken.map((b) => `  ${b.path} ${b.reason}`)].join("\n")
}

export function tidyNotice(input: Input, now = new Date()): string | null {
  if (input.hook_event_name !== "UserPromptSubmit" || (automaticPrompt(input.prompt) && !unattended())) return null
  const repo = mainRepo(typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd())
  if (!repo) return null
  const file = boardPath(repo)
  const owner = boardOwner(file)
  // 보드를 함께 쓰는 다른 저장소의 세션에는 안내하지 않는다. 정리는 보드가 있는 저장소의 메인이 한다
  if (!existsSync(file) || !owner || real(owner) !== real(repo) || tidiedToday(repo, now)) return null
  const session = typeof input.session_id === "string" ? input.session_id : ""
  return !session || firstPromptToday(repo, session, now, "board-tidy-hook") ? TIDY_NOTICE : null
}

// 한쪽 안내의 실패가 다른 안내를 막지 않게 한다
function quiet(work: () => string | null): string | null {
  try {
    return work()
  } catch {
    return null
  }
}

// 훅이 stdout 에 낼 줄. 알릴 것이 없으면 빈 문자열이다
export function hookOutput(input: Input, now = new Date()): string {
  const line = [quiet(() => nightNotice(input, now)), quiet(() => tidyNotice(input, now))].filter(Boolean).join("\n")
  return line ? JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: line } }) + "\n" : ""
}

if (import.meta.main) {
  await markClaudeSession()
  try {
    // 상태를 옮기는 중이면 세션을 오래 붙잡지 않는다
    limitStateWait()
    process.stdout.write(hookOutput(JSON.parse(readFileSync(0, "utf8")) as Input))
  } catch {
    // 세션 시작과 입력을 막지 않는다
  }
}
