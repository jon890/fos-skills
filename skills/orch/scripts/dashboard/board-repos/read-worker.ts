// 열린 메인 조회를 대시보드 이벤트 루프 밖에서 실행한다. 인자를 받지 않고, 요청으로 들어온 키를 경로로 쓰지 않는다.

import { parentPort } from "node:worker_threads"
import { readOpenMains } from "./read.ts"

try {
  parentPort?.postMessage(readOpenMains())
} catch {
  parentPort?.postMessage({ ok: false })
}
