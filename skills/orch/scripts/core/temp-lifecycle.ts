import { isObject, jsonEqual } from "./json.ts"

// 요청 번호는 작업과 용도 안에서만 구분한다. 다른 세션은 같은 요청을 가로채지 못한다.
export type TempRequest = {
  task: string
  dispatch: string
  session: string
  purpose: "pr-body" | "copy" | "home"
  request: string
}

export type TempOwner = TempRequest & {
  instance: string
  until: string
  recipient: string
}

export function label(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n\0]/.test(value)
}

export function validOwner(value: unknown): value is TempOwner {
  if (!isObject(value)) return false
  const { task, dispatch, session, purpose, request, instance, until, recipient } = value
  return (
    [task, dispatch, session, request, instance, until, recipient].every(label) &&
    (purpose === "pr-body" || purpose === "copy" || purpose === "home") &&
    jsonEqual(value, { task, dispatch, session, purpose, request, instance, until, recipient })
  )
}

export function requestKey({ task, purpose, request }: TempRequest): string {
  return JSON.stringify([task, purpose, request])
}

export function authorize(request: TempRequest, execution: TempOwner | null): TempOwner {
  if (!validOwner(execution)) throw new Error("활성 실행을 확인하지 못했다")
  const { instance, until, recipient, ...expected } = execution
  if (!jsonEqual(expected, request)) throw new Error("요청과 실행 기록이 다르다")
  return { ...expected, instance, until, recipient }
}

// 사용 번호는 발급 안에서 한 번만 쓴다. 늦은 반납이 새 사용을 끝내면 안 된다.
export type TempUse = { key: string; session: string; kind: "use" | "reserve"; ended: boolean }
export type Usage = { generation: number; uses: TempUse[] }
export type Action = { key: string; session: string; kind: "use" | "reserve" | "release" | "cancel" | "check" }
export type TempDecision = { ready: false; reason: string; retry: string } | { ready: true; id: string; generation: number }

export function firstUsage(session: string): Usage {
  return { generation: 1, uses: [{ key: "first", session, kind: "use", ended: false }] }
}

export function validUsage(value: unknown, session: string): value is Usage {
  if (!isObject(value) || !Array.isArray(value.uses)) return false
  const uses = value.uses
  if (!uses.every((u) => isObject(u) && label(u.key) && label(u.session) && (u.kind === "use" || u.kind === "reserve") && typeof u.ended === "boolean")) return false
  return (
    uses[0]?.key === "first" &&
    uses[0].session === session &&
    uses[0].kind === "use" &&
    new Set(uses.map((u) => u.key)).size === uses.length &&
    value.generation === uses.length + uses.filter((u) => u.ended).length
  )
}

export function changeUsage(usage: Usage, action: Action, stopped: boolean): Usage {
  const { key, session, kind } = action
  if (!label(key) || !label(session)) throw new Error("사용 번호와 세션이 필요하다")
  const old = usage.uses.find((u) => u.key === key)
  if (old && old.session !== session) throw new Error("다른 세션의 사용 기록이다")
  const generation = usage.generation + 1
  if (kind === "use" || kind === "reserve") {
    if (old && (old.ended || old.kind !== kind)) throw new Error("새 사용 번호가 필요하다")
    return old ? usage : { generation, uses: [...usage.uses, { key, session, kind, ended: false }] }
  }
  if (!old) throw new Error("등록하지 않은 사용이다")
  if (kind === "check") return usage
  if (kind !== (old.kind === "use" ? "release" : "cancel")) throw new Error("반납 또는 예약 해제 대상이 다르다")
  if (old.ended || (kind === "release" && !stopped)) return usage
  return { generation, uses: usage.uses.map((u) => (u === old ? { ...u, ended: true } : u)) }
}

export type TempHold = Extract<TempDecision, { ready: false }>

export function hold(reason: string, retry = "다음 점검"): TempHold {
  return { ready: false, reason, retry }
}

export function usageHold(usage: Usage): TempHold | null {
  if (usage.uses.some((u) => !u.ended && u.kind === "use")) return hold("사용 중이거나 자식 종료 미확인", "마지막 반납")
  if (usage.uses.some((u) => !u.ended)) return hold("후속 작업 예약", "예약 해제")
  return null
}

// 실행 관리자가 시스템 서비스와 해당 작업 그룹에서 새로 읽은 값만 받는다.
export type ServiceState = {
  systemService: boolean
  dedicatedAccount: boolean
  privateDisk: boolean
  protectedRegistry: boolean
  noOtherWriters: boolean
  confined: boolean
  entryBlocked: boolean
  restartBlocked: boolean
  serviceStopped: boolean
  group: "removed" | "present"
  events?: string
}

export function isolated(state: ServiceState | null): boolean {
  return state?.systemService === true && state.dedicatedAccount === true && state.privateDisk === true && state.protectedRegistry === true && state.noOtherWriters === true && state.confined === true
}

export function quiet(state: ServiceState | null): boolean {
  if (!state || !isolated(state) || state.entryBlocked !== true || state.restartBlocked !== true || state.serviceStopped !== true) return false
  if (state.group === "removed") return state.events === undefined
  if (state.group !== "present" || typeof state.events !== "string") return false
  const lines = state.events.trim().split("\n")
  return lines.every((line) => /^[a-z_]+ [01]$/.test(line)) && lines.filter((line) => line.startsWith("populated ")).join() === "populated 0"
}
