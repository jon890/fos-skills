// store/merge/head-facts.json 의 형식. lib/queue/head-facts.ts 만 읽고 쓴다.
// 여러 프로세스(머지 큐, 머지 전 검사)가 쓸 수 있어 옆 잠금(head-facts.json.lock) 안에서 다시 읽고 바꾼다.
import { isObject } from "../../core/json.ts"
import type { HeadFacts, HeadFile, HeadRunFact } from "../github/types.ts"

export const STORED = {
  path: "store/merge/head-facts.json",
  summary: "PR 의 HEAD 가 정하는 값(바뀐 파일, 최근 커밋, Actions 실행의 종류)을 적어, 같은 HEAD 를 보는 머지 큐와 머지 전 검사가 GitHub 에 다시 묻지 않게 한다.",
  cleanup: "PR 마다 마지막 HEAD 하나만 두고, 새로 적을 때 최근에 적은 PR 200개만 남긴다.",
}

// `<호스트>/<owner>/<repo>#<PR 번호>` 에서 그 PR 의 값으로 간다. 쓰는 쪽이 HEAD 를 맞춰 보고, files 는 base 와 baseSha 도 맞춰 본다.
// 체크의 상태, 라벨, Draft, 충돌 여부처럼 HEAD 가 그대로여도 바뀌는 값은 적지 않는다. 칸의 뜻은 lib/github/types.ts 의 HeadFacts 에 있다
export type StoredHeadFacts = Record<string, HeadFacts>

const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every((one) => typeof one === "string")

const isFile = (row: unknown): row is HeadFile =>
  isObject(row) && typeof row.filename === "string" && typeof row.status === "string" && (row.previous_filename === undefined || typeof row.previous_filename === "string")

const isRun = (run: unknown): run is HeadRunFact => isObject(run) && typeof run.event === "string" && typeof run.workflow === "number"

// 칸이 틀린 항목은 뺀다. 빠진 PR 은 GitHub 에 다시 묻는다
export function parseHeadFactsFile(value: unknown): StoredHeadFacts {
  if (!isObject(value)) return {}
  const found: StoredHeadFacts = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!isObject(entry)) continue
    const { head, base, baseSha, files, commits, runs } = entry
    if (typeof head !== "string" || typeof base !== "string" || typeof baseSha !== "string" || !texts(commits) || !isObject(runs) || !Object.values(runs).every(isRun)) continue
    if (files !== null && !(Array.isArray(files) && files.every(isFile))) continue
    found[key] = { head, base, baseSha, files, commits, runs: runs as Record<string, HeadRunFact> }
  }
  return found
}
