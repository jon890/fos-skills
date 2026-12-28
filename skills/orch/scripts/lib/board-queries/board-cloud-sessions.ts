// 보드에 표시할 클라우드 작업을 읽는다. 파일만 읽고 gh 와 orca 를 부르지 않는다. 기록 형식은 lib/cloud/cloud-sessions.schema.ts, 읽고 쓰는 일과 상태 전이는 lib/cloud/records.ts, 대기 목록은 lib/launch/launch-queue.ts 가 소유한다.
//
// 출력: {"sessions": [{"id", "item", "title", "state", "startedAt"(ISO), "url", "pr", "problems"?}], "waits": [{"id", "title", "reason"}], "error": null | "<읽지 못한 이유>"}
//     sessions 는 끝나지 않은 작업만 시작한 순서대로 넣는다. 지금 설정과 상관없이 낸다. 끈 뒤에도 도는 작업은 끝까지 보인다.
//     problems 는 상주 루프가 그 세션에 고치라고 보낸 문제다: {"ci"|"conflict"|"review": {"state": "sent"|"stuck", "at"(ISO)}}. 해당하는 것이 없으면 칸을 내지 않는다.
//     sent 는 보냈고 결과를 기다리는 것, stuck 은 루프가 더 보내지 않기로 했거나 리뷰 지적을 보내지 못해 메인이 볼 것이다.
//     보내지 못했거나, 갔는지 모르거나, 보낸 뒤 루프가 다음 판단을 할 시간을 넘긴 것은 내지 않는다. 아무도 고치지 않는 실패를 고치는 중으로 보이지 않으려는 것이다.
//     waits 는 클라우드에서 시작하기를 기다리는 작업을 등록한 순서대로 넣는다. reason 은 기다리는 이유이고, 아직 확인하지 않았으면 null 이다.
//     맥으로 되돌아온 작업은 넣지 않는다. 한쪽을 읽지 못해도 읽은 쪽은 낸다.
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import { ORDER_GAP_MS, type ProblemKind } from "../cloud/confirm.ts"
import { cloudRecords, unfinished, type CloudRecord, type CloudState } from "../cloud/records.ts"
import { mainCheckout } from "../git.ts"
import { launchWaits, type LaunchWait } from "../launch/launch-queue.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"

export type BoardProblems = Partial<Record<ProblemKind, { state: "sent" | "stuck"; at: string }>>
export type BoardCloud = { id: string; item: string | null; title: string; state: CloudState; startedAt: string; url: string | null; pr: number | null; problems?: BoardProblems }
export type BoardCloudWait = { id: string; title: string; reason: string | null }
export type CloudView = { sessions: BoardCloud[]; waits: BoardCloudWait[]; error: string | null }

const waiting = (row: LaunchWait): boolean => row.command === "launch" && !row.outcome && row.claimedAt === undefined && Boolean(row.cloud || row.cloudPending || row.cloudOnly)

// 루프는 보낸 지 ORDER_GAP_MS 가 지나면 다시 보내거나 메인에게 알린다. 그 두 배가 지나도 그대로면 루프가 멈춘 것으로 보고 보낸 기록을 믿지 않는다
const SENT_MAX_MS = 2 * ORDER_GAP_MS
const KINDS: ProblemKind[] = ["ci", "conflict", "review"]

function problemsOf(row: CloudRecord, now: number): BoardProblems | null {
  const found: BoardProblems = {}
  for (const kind of KINDS) {
    const problem = row.problems?.[kind]
    if (!problem) continue
    const stuck = problem.told === true || (kind === "review" && problem.outcome === "failed")
    // passes 는 보낸 뒤에 보내지 않기로 한 판단이다. 그 문제는 세션이 고치고 있지 않다
    const sent = problem.outcome === "sent" && now - problem.at < SENT_MAX_MS && (kind === "review" || !row.passes?.[kind])
    if (stuck || sent) found[kind] = { state: stuck ? "stuck" : "sent", at: new Date(problem.at).toISOString() }
  }
  return Object.keys(found).length ? found : null
}

function titleOf(row: LaunchWait): string {
  if (!row.spec) return row.id
  try {
    const spec = readSpecFrontmatter(readFileSync(row.spec, "utf8"))
    if (spec.format === "frontmatter") return spec.title ?? spec.meta.branch ?? basename(row.spec)
  } catch {
    // 지시서를 읽지 못해도 기다리는 작업은 보인다
  }
  return basename(row.spec)
}

export function readBoardClouds(repo: string): CloudView {
  const root = mainCheckout(repo)
  const now = Date.now()
  const errors: string[] = []
  const read = <T>(rows: () => T[]): T[] => {
    try {
      return rows()
    } catch (error) {
      errors.push((error as Error).message)
      return []
    }
  }
  const records = read(() => cloudRecords(root))
    .filter(unfinished)
    .sort((a, b) => a.startedAt - b.startedAt)
  // 기록을 쓰고 대기 목록에서 빼기 전에 끊긴 작업은 시작한 쪽으로만 센다
  const waits = read(() => launchWaits(root))
    .filter((row) => waiting(row) && !records.some((record) => record.id === row.id))
    .sort((a, b) => a.registeredAt - b.registeredAt)
  return {
    sessions: records.map((row) => {
      const { id, item, title, state, startedAt, url, pr } = row
      const problems = problemsOf(row, now)
      return { id, item, title, state, startedAt: new Date(startedAt).toISOString(), url, pr, ...(problems ? { problems } : {}) }
    }),
    waits: waits.map((row) => ({ id: row.id, title: titleOf(row), reason: row.prHold ?? row.cloudBlocked ?? null })),
    error: errors.length ? errors.join(" / ") : null,
  }
}
