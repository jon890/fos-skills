// store/merge/queue-join/<merge-with-finish pid>/queue.json 의 형식. 읽고 쓰는 곳은 queue/steps/handover.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/queue-join/<merge-with-finish pid>/queue.json",
  summary: "머지 큐가 제 프로세스와 설정을 소개하는 파일이며, 뒤에 직접 건 큐가 PR 을 넘겨도 되는지 이것으로 정한다.",
  cleanup: "큐를 띄운 `merge-with-finish` 가 큐가 끝나면 폴더째 지운다.",
}

export type JoinHost = {
  // 이 머지 큐 프로세스. 폴더 이름의 pid(merge-with-finish)와 다르다
  pid: number
  // 그 프로세스의 시작 시각과 명령줄(lib/process.ts 의 identity). 넘기는 쪽이 잠금을 쥔 큐와 같은 프로세스인지 본다
  identity: string
  // 이 큐의 Run(정리 인자의 --run). 없으면 빈 문자열이다. 넘기는 큐의 Run 과 같아야 한다
  run: string
  // 이 큐가 PR 을 판정하고 머지하고 정리하는 데 쓰는 설정(queue/steps/handover.ts 의 termsOf). 넘기는 큐의 것과 하나라도 다르면 넘기지 않는다.
  // 열쇠는 머지 큐의 옵션 이름과 sweep(Run 을 뺀 정리 인자), hooks(핸들러가 있는 이벤트), allowNoChecks 다. 다른 큐와 달라도 되는 옵션은 들지 않는다
  terms: Record<string, unknown>
}

// 칸이 하나라도 틀리면 null 이다. 넘기는 쪽은 소개 파일이 없는 옛 큐와 같게 본다
export function parseJoinHost(value: unknown): JoinHost | null {
  if (!isObject(value)) return null
  const { pid, identity, run, terms } = value
  if (typeof pid !== "number" || typeof identity !== "string" || typeof run !== "string" || !isObject(terms)) return null
  return { pid, identity, run, terms }
}
