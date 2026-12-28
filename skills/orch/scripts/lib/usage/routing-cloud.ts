// 클라우드 작업을 처리 기록(routing-log.ts)의 dispatch 로 옮긴다. 클라우드 작업은 띄우기 이력에 남지 않고 cloud-sessions.json 에만 있다.
//
// 시작할 때  cloudWork 가 종류(row), 맡기기 전 크기, 계열 이름을 풀어 쓴 모델을 기록에 남긴다. 그 뒤에 지시서를 고치거나 지워도 값이 바뀌지 않는다.
// PR 이 끝날 때  cloudRunsOf 가 그 PR 의 클라우드 작업을 고른다. 세션이 생긴 작업(launchedAt 이 있고 failure 가 없다)만 본다.
//   PR 을 연 작업    본문에 한 줄로 있는 작업 표시가 먼저고, 기록의 PR 번호와 달라도 연결한다. 다른 작업의 표시만 있으면 그 작업의 PR 이 아니다.
//                   표시가 없으면 기록의 PR 번호가 같거나, 번호를 찾지 못한 작업은 본문에 그 세션의 주소가 있는 것이다
//   앞선 시도        PR 을 연 작업이나 맥 실행이 따로 있을 때만, 같은 브랜치에 push 하고 PR 을 찾지 못한 작업을 더한다
// 클라우드 세션의 대화 기록은 맥에 없어 토큰, 질문, 준비 시각은 모름이다. 0 을 적지 않는다.
import { relative } from "node:path"
import { canonicalModel, CURRENT_FAMILY_IDS } from "../../core/model-names.ts"
import type { CloudRecord, CloudWork } from "../cloud/cloud-sessions.schema.ts"
import { actualOf } from "../cloud/prompt.ts"
import { prBasis, writtenLines } from "../cloud/track.ts"
import { realPath } from "../fs.ts"
import { measureInput, unmeasured } from "../launch/work-assignment.ts"
import type { RoutingRecord } from "./routing-log.schema.ts"

type Json = Record<string, any>
type Dispatch = RoutingRecord["dispatches"][number]

const ms = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN)
const MARK_LINE = /^<!-- orch-cloud ([\w-]+) -->$/

export const cloudDispatchId = (id: string): string => `cloud:${id}`

// root 는 세션이 시작할 커밋을 받아 둔 checkout 이다. 크기를 재지 못해도 시작은 막지 않는다
export function cloudWork(repo: string, root: string, spec: string, text: string, model: string, row: string | null): CloudWork {
  let input_size
  try {
    input_size = measureInput(root, relative(realPath(repo), realPath(spec)), text)
  } catch {
    input_size = unmeasured("spec_unmeasurable")
  }
  // `--model opus` 는 띄우는 때의 그 계열 최신이다. 계열 이름만 남기면 집계가 옛 세대로 읽는다(core/model-names.ts)
  return { task_row: row, input_size, model: CURRENT_FAMILY_IDS[model] ?? canonicalModel(model)! }
}

// 세션이 그 브랜치에 push 한 것을 확인한 작업인지. Claude 세션은 루프가 시작 확인이나 브랜치 머리를 남긴다.
// Codex 실행은 그 전에 끝날 수 있어 원격 확인이나 결과에 적은 커밋만 남는다
const pushed = (row: CloudRecord): boolean =>
  row.startSeenAt !== undefined || row.branchHead !== undefined || row.codex?.remote === "있음" || (row.codex?.head !== undefined && row.codex.remote !== "없음")

// work 가 없는 작업은 그 칸이 생기기 전에 시작했다. 계열 이름의 세대가 바뀐 시각 뒤에 시작했으면 그때의 세대로 풀고,
// 앞이면 계열 이름을 그대로 둬 집계가 옛 세대로 읽는다. 다음 세대 교체와 무관해야 해 CURRENT_FAMILY_IDS 를 쓰지 않는다
const GENERATION_CHANGED = Date.parse("2026-12-22T09:30:44Z")
const CHANGED_IDS: Readonly<Record<string, string>> = { opus: "claude-opus-5-6", sonnet: "claude-sonnet-5-6" }
const unstoredModel = (row: CloudRecord): string => (row.launchedAt! >= GENERATION_CHANGED ? CHANGED_IDS[row.model] : undefined) ?? row.model

// 루프가 작업 표시나 세션 주소로 확인한 PR 인지. 주소를 지운 뒤에는 이 근거만 남는다
const confirmed = (row: CloudRecord, pr: number): boolean => row.pr === pr && (row.prBy === "mark" || row.prBy === "address")

// 이 PR 의 클라우드 작업. after 는 같은 브랜치 앞 PR 이 끝난 시각, macBefore 는 PR 을 만들기 전에 띄운 맥 실행이 있는지다.
// opener 는 PR 을 연 작업 가운데 마지막이고, sure 는 번호, 표시, 주소 근거로 확인한 것이다. 앞선 시도는 둘 다 아니다
export type CloudRuns = { runs: CloudRecord[]; opener: CloudRecord | null; sure: CloudRecord | null }

export function cloudRunsOf(records: CloudRecord[], pr: Json, after: number, macBefore: boolean): CloudRuns {
  const created = ms(pr.createdAt)
  const body = typeof pr.body === "string" ? pr.body : ""
  // 코드 블록이나 인용문에 옮겨 적은 표시는 그 작업을 말한 것이지 그 작업의 PR 이라는 뜻이 아니다
  const marks = writtenLines(body).flatMap((line) => MARK_LINE.exec(line.trim())?.[1] ?? [])
  const none = { runs: [], opener: null, sure: null }
  // 우리 기록에 없는 표시는 상대 인스턴스의 PR 이다
  if (marks.length && !records.some((row) => marks.includes(row.id))) return none
  const ran = records.filter((row) => row.launchedAt !== null && row.failure === null).sort((a, b) => a.launchedAt! - b.launchedAt!)
  // GitHub 의 시각은 초 단위다
  const startedBefore = (row: CloudRecord) => Math.floor(row.launchedAt! / 1000) * 1000 <= created
  const onBranch = (row: CloudRecord) => row.branch === pr.headRefName && row.launchedAt! > after && startedBefore(row)
  const opened = ran.filter((row) => {
    // 표시가 번호보다 먼저다. 세션이 PR 을 닫고 다시 만들면 기록에는 앞 번호가 남는다
    if (marks.length) return marks.includes(row.id) && (row.pr === pr.number || startedBefore(row))
    if (row.pr !== null && row.pr !== pr.number) return false
    // 브랜치 이름만으로 붙인 번호는, 맥 실행이 있으면 push 를 본 작업만 받는다
    if (row.pr !== null) return confirmed(row, pr.number) || !macBefore || pushed(row)
    return onBranch(row) && prBasis(row, body) === "address"
  })
  const tried = opened.length || macBefore ? ran.filter((row) => row.pr === null && !opened.includes(row) && onBranch(row) && pushed(row)) : []
  const runs = [...opened, ...tried].sort((a, b) => a.launchedAt! - b.launchedAt!)
  const sure = opened.findLast((row) => confirmed(row, pr.number) || prBasis(row, body) !== "branch") ?? null
  return { runs, opener: opened.at(-1) ?? null, sure }
}

// 요청한 조합과 세션이 PR 본문에 적은 실제 조합을 따로 둔다. 적지 않았으면 effective 는 null 이다.
// verify 는 그 본문이 이 작업의 것인지다. 앞선 시도에는 남의 본문의 값을 옮기지 않는다
export function cloudDispatch(row: CloudRecord, pr: Json, opened: boolean, verify: boolean): Dispatch {
  // 실제 모델 줄은 Claude 세션만 적는다(lib/cloud/prompt.ts 의 actualOf)
  const actual = row.provider === "codex" ? null : (row.actual ?? (verify && typeof pr.body === "string" ? actualOf(pr.body) : null))
  return {
    dispatch: cloudDispatchId(row.id),
    at: new Date(row.launchedAt!).toISOString(),
    place: "cloud",
    agent: row.provider === "codex" ? "codex" : "claude",
    model: row.work?.model ?? unstoredModel(row),
    effort: row.effort,
    effective: actual ? { agent: "claude", model: actual.model, ...(actual.effort ? { effort: actual.effort } : {}) } : null,
    experiment: null,
    row: row.work?.task_row ?? null,
    retry_of: null,
    opened_pr: opened,
    tokens: null,
    tokens_source: null,
  }
}

// 이 칸이 생기기 전에 시작한 작업의 지시서는 그 뒤에 고쳤을 수 있어 지금 읽지 않는다
export const cloudInputSize = (row: CloudRecord) => row.work?.input_size ?? unmeasured("cloud_start_unrecorded")
