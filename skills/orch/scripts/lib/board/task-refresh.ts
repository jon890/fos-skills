// 보드 새로 고침이 외부 업무 상태를 읽고 보드와 비교한다. 업무는 읽기만 하고 GitHub 조회 장부에 넣지 않는다.
import { hash } from "./refresh-state.ts"
import type { Result, Finding } from "./refresh-state.schema.ts"
import { HOUR } from "../github/refresh-budget.ts"
import { ConnectorDown, readTaskState, taskAdapter, taskIdentifier } from "./task-adapters.ts"

// 한 회차에 읽는 업무 수와 한 번의 시한. 넘는 업무는 오래전에 시도한 것부터 다음 회차에 읽는다
export const TASK_LIMIT = 10
export const TASK_TIMEOUT_MS = 5000
// GitHub 조회를 시작하지 못한 자동 회차는 10분마다 다시 돈다. 그때 연결기를 몰아서 부르지 않는 시간이다. 정상 간격보다 조금 짧다
const RECENT_MS = HOUR - 600000

export const readRecently = (results: Record<string, Result>) => Object.values(results).some((result) => Date.now() - (result.tried ?? 0) < RECENT_MS)

// id 가 null 이면 조회 미지원이다. link 는 사람에게 보일 주소나 업무 번호다
export type TaskTarget = { id: string | null; link: string; items: string[] }
export type TaskTargets = { targets: Map<string, TaskTarget>; error?: string }

// 읽을 업무는 이 저장소 항목에서 고른다. 공유 보드의 다른 저장소 항목도 같은 업무를 쓰면 끝났는지 볼 때 함께 센다
export function taskTargets(repo: string, local: Record<string, unknown>[], board = local): TaskTargets {
  const own = new Set(local.map((item) => String(item.id)))
  const rows = board.map((item) => ({ item: String(item.id), url: String(item.task ?? ""), ref: String(item["task-ref"] ?? "") })).filter((row) => row.url || row.ref)
  const targets = new Map<string, TaskTarget>()
  if (!rows.some((row) => own.has(row.item))) return { targets }
  let adapter: ReturnType<typeof taskAdapter> = null
  let error: string | undefined
  try {
    adapter = taskAdapter(repo)
  } catch (e) {
    error = "업무 연결 설정 오류: " + (e as Error).message
  }
  // 주소와 번호를 함께 가진 항목이 있으면 번호만 가진 항목도 같은 업무로 묶는다
  const byRef = new Map(rows.flatMap((row) => (row.url && row.ref && taskIdentifier(adapter, row.url, row.ref) ? [[row.ref, row] as const] : [])))
  const identify = (row: (typeof rows)[number]) => {
    const source = !row.url && byRef.get(row.ref) ? byRef.get(row.ref)! : row
    const id = taskIdentifier(adapter, source.url, source.ref)
    const link = source.url || source.ref
    return { id, link, key: id ? `task:${adapter!.kind}:${id}` : "task:" + link }
  }
  for (const row of rows.filter((r) => own.has(r.item))) {
    const { id, link, key } = identify(row)
    const target = targets.get(key) ?? { id, link, items: [] }
    target.items.push(row.item)
    targets.set(key, target)
  }
  // 다른 저장소의 번호만 있는 업무는 그쪽 기본 프로젝트를 몰라 묶지 않는다
  for (const row of rows.filter((r) => !own.has(r.item) && (r.url || r.ref.includes("/")))) targets.get(identify(row).key)?.items.push(row.item)
  return { targets, error }
}

// maxAge 안에 읽은 업무는 다시 읽지 않고 그 결과를 fresh 로 친다
export async function readTasks(prior: Record<string, Result>, { targets, error }: TaskTargets, deadline: number, maxAge = 0) {
  const results: Record<string, Result> = {}
  const fresh = new Set<string>()
  const supported: string[] = []
  for (const [key, target] of targets) {
    const revision = hash([key, [...target.items].sort()])
    if (error) results[key] = { ...prior[key], revision, status: "deferred", reason: error }
    else if (target.id === null) results[key] = { revision, status: "unsupported", reason: "조회 미지원" }
    else if (prior[key]?.status === "ok" && prior[key].revision === revision && Date.now() - (prior[key].at ?? 0) < maxAge) {
      results[key] = prior[key]
      fresh.add(key)
    } else {
      results[key] = { ...(prior[key] ?? { status: "deferred", reason: "회차 상한" }), revision }
      supported.push(key)
    }
  }
  let down: string | undefined
  for (const key of supported.sort((a, b) => (results[a].tried ?? 0) - (results[b].tried ?? 0)).slice(0, TASK_LIMIT)) {
    const result = results[key]
    const left = deadline - Date.now()
    if (down || left <= 0) {
      results[key] = { ...result, status: "deferred", reason: down ?? "실행 시한" }
      continue
    }
    try {
      const { closed, stamp } = await readTaskState(targets.get(key)!.id!, Math.min(TASK_TIMEOUT_MS, left))
      results[key] = { revision: result.revision, status: "ok", at: Date.now(), tried: Date.now(), last: { kind: "task", state: closed ? "closed" : "open", stamp } }
      fresh.add(key)
    } catch (e) {
      const reason = (e as Error).message
      if (e instanceof ConnectorDown) down = "연결기를 쓸 수 없다: " + reason
      results[key] = { ...result, tried: Date.now(), status: down ? "deferred" : "failed", reason: down ?? reason }
    }
  }
  return { results, fresh }
}

// 보드 항목이 모두 끝났는지와 업무 상태가 다르면 알린다. 어느 쪽이 먼저 끝났어도 낸다
export function taskFindings({ targets }: TaskTargets, results: Record<string, Result>, items: Map<unknown, Record<string, unknown>>): Finding[] {
  return [...targets].flatMap(([key, { link, items: ids }]) => {
    const result = results[key]
    if (result?.status !== "ok" || !result.last) return []
    const open = ids.filter((id) => items.get(id)?.status !== "done")
    const closed = result.last.state === "closed"
    if (closed === !open.length) return []
    const reason = closed ? `업무는 끝났는데 보드 항목이 열려 있다: ${open.join(" ")}` : "보드는 끝났지만 업무가 열려 있다"
    return [{ key, keys: [key], at: result.at, reason: reason + ", " + link, revision: hash([closed, open]) }]
  })
}
