// 설정 파일과 업무 도구 호출. DOORAY_BIN 과 timeoutMs 는 가짜 CLI 를 쓰는 테스트에서도 사용한다.
// 실제 사내 CLI 의 응답 맨 위 id 와 한글 프로젝트 코드 조회는 코디네이터 환경에서 별도로 확인한다.
import { taskAdapterOf, templateUrl, doorayParts, normalizeRef } from "../../core/task-adapters.ts"
import type { TaskAdapter } from "../../core/task-adapters.ts"
import { loadConfig } from "../config.ts"
import { runAsync, withRunDeadline } from "../proc.ts"

export function taskAdapter(repo: string): TaskAdapter | null {
  return taskAdapterOf(loadConfig(repo))
}

export async function resolveTaskUrl(adapter: TaskAdapter, ref: string, opts?: { dooray?: string; timeoutMs?: number }): Promise<string> {
  if (adapter.kind === "url-template") return templateUrl(adapter, ref)
  const parts = doorayParts(ref)
  if (!parts) throw new Error(`업무 번호를 프로젝트와 번호로 나누지 못했다: ${ref}`)
  const result = await runAsync([opts?.dooray ?? process.env.DOORAY_BIN ?? "dooray", "--json", "post", "get", parts.project, parts.number], { timeoutMs: opts?.timeoutMs ?? 15000 })
  if (result.code === 127) throw new Error("dooray 명령을 찾지 못했다")
  if (result.code !== 0) throw new Error(`dooray post get: ${(result.stderr || result.stdout).trim().split(/\r?\n/)[0] || "조회 실패"}`)
  let id: unknown
  try {
    id = JSON.parse(result.stdout)?.id
  } catch {}
  if (!((typeof id === "string" && id.trim()) || (typeof id === "number" && Number.isFinite(id)))) throw new Error("dooray post get: 응답에 id 가 없다")
  return `${adapter.webUrl}/project/tasks/${id}`
}

// 연결기를 쓸 수 없다(명령 없음, 로그인 풀림, 한도, 응답 없음). 그 연결기의 대상만 미룬다
export class ConnectorDown extends Error {}

// dooray CLI 가 그 업무 하나를 거절한 종료 코드. 나머지 실패는 연결기 전체의 일로 본다
const TASK_ONLY = [1, 44]

// 상태를 읽을 식별자. 주소가 있으면 주소에서, 없으면 업무 번호에서 꺼낸다. null 은 조회 미지원이다
export function taskIdentifier(adapter: TaskAdapter | null, url: string, ref: string): string | null {
  if (adapter?.kind !== "dooray") return null
  if (!url) return doorayParts(normalizeRef(adapter, ref)) ? normalizeRef(adapter, ref) : null
  try {
    const parsed = new URL(url)
    const id = /^\/(?:project\/tasks|task\/to|task\/\d+)\/(\d+)\/?$/.exec(parsed.pathname)?.[1]
    return id && parsed.host === adapter.host ? id : null
  } catch {
    return null
  }
}

// identifier 는 taskIdentifier 의 값이다. 업무를 읽기만 한다
export async function readTaskState(identifier: string, timeoutMs: number): Promise<{ closed: boolean; stamp: string }> {
  const parts = doorayParts(identifier)
  const args = parts ? [parts.project, parts.number] : ["--id", identifier]
  // 시한을 실행 시한으로 걸어야 지나는 즉시 끊는다. 명령의 timeoutMs 만 주면 TERM 을 무시하는 자식을 KILL 유예만큼 더 기다린다
  const result = await withRunDeadline(performance.now() + timeoutMs, () => runAsync([process.env.DOORAY_BIN ?? "dooray", "--json", "post", "get", ...args])).catch((error: Error) => {
    throw new ConnectorDown(error.message || "실행 시한")
  })
  if (result.code !== 0) {
    const reason = `dooray post get: ${(result.stderr || result.stdout).trim().split(/\r?\n/)[0] || "종료 코드 " + result.code}`
    throw !TASK_ONLY.includes(result.code) ? new ConnectorDown(reason) : new Error(reason)
  }
  let post: { workflowClass?: unknown; closed?: unknown; updatedAt?: unknown } | undefined
  try {
    post = JSON.parse(result.stdout)
  } catch {}
  const closed = typeof post?.workflowClass === "string" ? post.workflowClass === "closed" : post?.closed
  if (typeof closed !== "boolean") throw new Error("dooray post get: 응답에 상태가 없다")
  return { closed, stamp: String(post?.updatedAt ?? "") }
}
