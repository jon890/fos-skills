// 상한 때문에 할 일을 받지 못한 Codex worker 를 다른 제공자로 바꾼다. 앞 단계들이 sendToWorker 로 보내다 거절된 dispatch 를 모아 본다.
// 어떤 worker 를 어떻게 바꾸는지는 steps/codex-cap.ts 머리 주석의 「바꿀 worker」 2 와 「바꾸는 법」 에 있다.

import { capText, codexCap, READ_MS } from "../../lib/accounts/codex-cap.ts"
import { readPause } from "../../lib/worker/pause.ts"
import { takeCapRefusals } from "../../worker/send-to-worker.ts"
import { codexWorkers, keep, keptOf, moveAll, overCap } from "./codex-cap.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"

export async function moveRefusedCodex(ctx: StepContext, state: StepState): Promise<StepResult> {
  const refused = new Set(takeCapRefusals())
  const cap = refused.size > 0 ? overCap(codexCap(READ_MS)) : null
  if (!cap) return {}
  // 앞 단계(enforceCodexCap)가 이번 틱에 적은 값을 이어 쓴다
  const kept = keptOf({ ...ctx.previous, ...state.errors })
  await moveAll(
    ctx,
    // 한도 화면에 멈춘 worker 는 WORKER-LIMITED 를 받은 코디네이터가 옮긴다
    codexWorkers(ctx).filter(({ dispatch }) => refused.has(dispatch) && !kept.waits[dispatch] && !state.limited.has(dispatch) && !readPause(dispatch)),
    capText(cap),
    kept,
  )
  return { errors: keep({ ...ctx.previous, ...state.errors }, kept) }
}
