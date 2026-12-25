// 다른 세션 PR 연결 기록 `store/board/board-follow.json`(docs/features/board/board-follow/design.md 「연결 기록」). 형식은 lib/board/board-follow.schema.ts 가 정의한다.
// 쓰기는 파일 옆 잠금 안에서 읽고 rename 으로 바꾼다(lib/board/board-unmatched.ts 와 같다). 훅과 사건 목록은 잠금 없이 읽는다(peekFollowState).
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { savedText, withStateLock } from "../fs.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { emptyFollowState, parseFollowState, type FollowState, type LinkRecord } from "./board-follow.schema.ts"

export const followStateFile = (repo: string): StateFile => stateFile(repo, "board-follow.json")

// 잠금 없이 읽는다. 없으면 빈 기록이다. 깨진 파일은 던진다
export function peekFollowState(repo: string): FollowState {
  const text = savedText(followStateFile(repo))
  return text === null ? emptyFollowState() : parseFollowState(JSON.parse(text))
}

// 잠금 안에서 읽고 work 가 고친 기록을 쓴다. 깨진 파일은 덮지 않고 던진다
export function updateFollowState<T>(repo: string, work: (state: FollowState) => T): T {
  return withStateLock(followStateFile(repo), (path) => {
    const state = peekFollowState(repo)
    const result = work(state)
    writeFileAtomic(path, JSON.stringify(state))
    return result
  })
}

export function setRecord(state: FollowState, id: string, pr: string, record: LinkRecord): void {
  // 항목 id 는 보드 값이라 `__proto__` 같은 이름도 칸으로 둔다
  if (!Object.hasOwn(state.prs, id)) Object.defineProperty(state.prs, id, { value: {}, enumerable: true, configurable: true, writable: true })
  state.prs[id][pr] = record
}

// 그 항목에서 제외한 PR(orch board ignore 의 기록) 번호. 기록을 그대로 읽으므로 되돌린 PR(auto-undone)도 제외했으면 든다. 깨진 파일은 던진다
export function ignoredRecords(repo: string, id: string): string[] {
  const state = peekFollowState(repo)
  return Object.keys(state.prs[id] ?? {}).filter((pr) => state.prs[id][pr].state === "ignored")
}

// PR 들을 그 항목에서 제외한 것으로 적는다. 이미 있는 기록은 머지 시각 같은 다른 칸을 둔다. 인계를 받는 board/board-handoff.ts 가 쓴다.
// only 면 목록에 없는 제외 기록을 지운다. 지운 PR 은 처음 보는 PR 과 같아진다(lib/board/board-unmatched.ts 의 releaseIgnored)
export function receiveIgnored(repo: string, id: string, prs: readonly string[], only: boolean): void {
  if (prs.length === 0 && (!only || ignoredRecords(repo, id).length === 0)) return
  updateFollowState(repo, (state) => {
    for (const [pr, record] of Object.entries(state.prs[id] ?? {})) if (only && record.state === "ignored" && !prs.includes(pr)) delete state.prs[id][pr]
    for (const pr of prs) {
      const record = state.prs[id]?.[pr]
      if (record) record.state = "ignored"
      else setRecord(state, id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null })
    }
  })
}
