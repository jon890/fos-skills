// 다른 세션 PR 연결 기록 `<orch 루트>/state/board-follow.json`(docs/features/board/board-follow/design.md 「연결 기록」). 형식은 lib/board/board-follow.schema.ts 가 정의한다.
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
