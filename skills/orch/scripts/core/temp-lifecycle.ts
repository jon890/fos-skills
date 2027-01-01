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
