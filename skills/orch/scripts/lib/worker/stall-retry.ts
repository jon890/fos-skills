// 멈춘 worker 다시 진행시키기: 저장소에 worker-stalled 핸들러가 없을 때 상주 루프가 쓰는 코어 기본 동작이다(loop/steps/stalls.ts 의 notifyStall).
// state=error 로 멈춘 worker 에게 멈춤(since)마다 limit 번까지 「계속 진행해」 를 `orch worker send` 로 보낸다.
// limit 은 pipeline.stall_error_retries 다(기본 3, 0 이면 끈다). 상한에 닿았거나 error 가 아닌 멈춤이면 보내지 않고 false 를 돌려, 부른 쪽이 코디네이터에게 알린다.
// 횟수는 <orch 루트>/state/stall-retries.json 에 둔다. 형식은 stall-retries.schema.ts 가 정의한다.
// 쓰는 도중에 끝나도 앞 내용이 남게 임시 파일에 쓰고 이름을 바꾼다.

import { existsSync, readFileSync } from "node:fs"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { stateFile } from "../state-layout.ts"
import { parseStallRetries, type StallRetries } from "./stall-retries.schema.ts"

// 기본값은 키 정의 표(core/config-keys.ts)가 갖는다
export { DEFAULT_STALL_ERROR_RETRIES } from "../../core/config-keys.ts"
export const RETRY_BODY = "계속 진행해"

function readTries(file: string): StallRetries {
  if (!existsSync(file)) return {}
  try {
    return parseStallRetries(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    // 깨진 기록은 처음부터 센다
    return {}
  }
}

// 보낼 차례면 횟수를 올려 쓰고 true 다. send 가 던지면 올린 횟수는 그대로 둔다(같은 멈춤을 무한히 다시 시도하지 않는다).
// send 가 Promise 를 돌려주면 그 전송이 끝난 뒤에 true 를 돌려준다. 전송 전에 돌아오면 부른 쪽이 다음 판정으로 넘어간다.
export async function retryStalled(
  repo: string,
  stall: { dispatch: string; state: string; since: string },
  limit: number,
  send: (dispatch: string, body: string) => void | Promise<void>,
): Promise<boolean> {
  if (stall.state !== "error" || limit <= 0) return false
  const due = stateFile(repo, "stall-retries.json").write((file) => {
    const all = readTries(file)
    const before = all[stall.dispatch]
    const tries = before?.since === stall.since && Number.isInteger(before.tries) ? before.tries : 0
    if (tries >= limit) return false
    all[stall.dispatch] = { since: stall.since, tries: tries + 1 }
    writeFileAtomic(file, JSON.stringify(all))
    return true
  })
  if (!due) return false
  await send(stall.dispatch, RETRY_BODY)
  return true
}
