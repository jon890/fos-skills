// 대시보드 작업보드의 저장소 목록. 서버는 프로세스를 시작할 때 createLiveBoardRepos 를 한 번 만들고 요청마다 list 와 resolve 를 부른다.
// list 가 주는 { key, version, label } 이 화면 선택지다. resolve 가 주는 root 와 runs 는 그 다음 조회 모듈에만 넘긴다.
// 화면과 응답 경로에 연결하는 일은 마지막 PR 이 한다.
//
// list(): Promise<{ ok: true, repos: { key, version, label }[] } | { ok: false, kind: "unavailable" }>
// resolve(key, version): Promise<{ ok: true, root, runs } | { ok: false, kind: "missing" | "changed" | "unavailable" }>
//   missing 은 없거나 닫힌 키, changed 는 살아 있는 Run 구성이 바뀐 키, unavailable 은 목록 조회 실패다.

import { createBoardRepos } from "./catalog.ts"
import type { BoardRepos } from "./catalog.ts"
import { runOffThread } from "./thread.ts"

const READ_TIMEOUT_MS = 15_000

export function createLiveBoardRepos(options?: { timeoutMs?: number; workerUrl?: URL }): BoardRepos {
  const timeoutMs = options?.timeoutMs ?? READ_TIMEOUT_MS
  const workerUrl = options?.workerUrl ?? new URL("./read-worker.ts", import.meta.url)
  return createBoardRepos(() => runOffThread(workerUrl, timeoutMs), { timeoutMs: timeoutMs + 1_000 })
}

export { createBoardRepos } from "./catalog.ts"
export type { BoardRepoChoice, BoardRepoListResult, BoardRepoResolveResult, BoardRepos } from "./catalog.ts"
