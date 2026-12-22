import { ACTIVE_STATE, LIVE_STATES, lookupWorkerTerminals } from "../worker/worker-terminal.ts"

// 보드의 빠른 터미널 조회. 해제된 터미널까지 보는 첫 조회는 승인 모듈이 맡는다.
// worker 를 모르면(null) timeout 이 그 까닭이 Orca 조회 시간 초과인지 알린다
export async function checkLiveWorkerTerminal(handle: string): Promise<{ worker: boolean | null; timeout: boolean }> {
  const result = await lookupWorkerTerminals([handle], { states: [ACTIVE_STATE, ...LIVE_STATES] })
  return result.ok ? { worker: result.found.has(handle), timeout: false } : { worker: null, timeout: result.timeout }
}
