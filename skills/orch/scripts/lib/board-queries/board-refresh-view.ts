// 보드 창이 새로 고침 요약을 읽는다. 훅에서 불러오므로 Node 내장 모듈을 쓰지 않는다.
// 기록이 없는 것, 읽지 못한 것, 형식이 틀린 것을 나눠 준다. 읽지 못한 것을 성공이나 0개로 보이지 않게 하려는 것이다
import { parseRound, type RefreshRound } from "../board/refresh-round.schema.ts"
import { parseSummary, type RefreshSummary } from "../board/refresh-summary.schema.ts"

export type SummaryView = ({ summary: RefreshSummary } | { missing: true } | { error: string }) & { round?: RefreshRound }
type SummaryFiles = { exists: (file: string) => Promise<boolean>; read: (file: string) => Promise<string> }

// 파일이 처음부터 없는 저장소에서 경로를 다시 묻는 간격(읽은 횟수). 물을 때마다 프로세스를 띄운다
const ASK_AGAIN = 12

const isTime = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value))

export function summaryOf(value: unknown): RefreshSummary | null {
  const found = parseSummary(value)
  if (!found || !isTime(found.at) || (found.success !== undefined && !isTime(found.success))) return null
  if (![found.closed, found.checked, found.comparing, found.confirm].every((count) => Number.isSafeInteger(count) && count >= 0)) return null
  if (found.error !== undefined && (typeof found.error !== "string" || !found.error)) return null
  if (found.answers !== undefined && !(Array.isArray(found.answers) && found.answers.every((round) => typeof round === "string"))) return null
  return found
}

// ask 는 요약 파일의 경로를 묻는 명령이다. 상태 파일을 새 자리로 옮기면 기억한 경로의 파일이 없어지므로,
// 있던 파일이 없어졌으면 바로, 처음부터 없으면 가끔 다시 묻는다
export function boardSummaryReader(ask: () => Promise<string>, files: SummaryFiles, now = Date.now): () => Promise<SummaryView> {
  let file = "",
    roundFile = ""
  let seen = false
  let missing = 0
  let failed = ""
  async function current(): Promise<SummaryView> {
    try {
      if (!file || !(await files.exists(file))) {
        if (seen || missing++ % ASK_AGAIN === 0) {
          seen = false
          try {
            const [found, nextRound] = (await ask()).trim().split("\n")
            roundFile = nextRound?.startsWith("/") ? nextRound : ""
            if (!found.startsWith("/")) throw new Error("요약 파일 경로를 찾지 못했어요")
            file = found
            failed = ""
          } catch (error) {
            failed = (error as Error).message
          }
        }
        if (failed) return { error: failed }
        if (!(await files.exists(file))) return { missing: true }
      }
      seen = true
      missing = 0
      const summary = summaryOf(JSON.parse(await files.read(file)))
      return summary ? { summary } : { error: "요약의 형식이 틀렸어요" }
    } catch (error) {
      return { error: error instanceof SyntaxError ? "요약의 형식이 틀렸어요" : String((error as Error)?.message || error) }
    }
  }
  return async () => {
    const view = await current()
    if (!roundFile) return view
    try {
      const round = parseRound(JSON.parse(await files.read(roundFile)))
      if (!round) return view
      if ("summary" in view && view.summary.round !== round.id && Date.parse(view.summary.at) >= round.start) return view
      if (round.phase !== "finished" && now() >= round.deadline) round.phase = "interrupted"
      return { ...view, round }
    } catch {
      return view
    }
  }
}
