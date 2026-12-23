// 다른 세션 PR 연결 기록 `<orch 루트>/state/board-follow.json`(docs/features/board/board-follow/design.md 「연결 기록」).
//   cursor  기준 브랜치에서 마지막으로 본 first-parent 커밋
//   since   생성 시각(createdAt)과 worker 줄이 없는 항목을 루프가 처음 본 시각
//   prs     항목마다 PR 별 기록. state 는 pending(다음 틱에 반영), held(알리고 붙이지 않음), skipped(판정할 파일 없음),
//           ignored(orch board ignore), linked(연결함). stages 는 바꾼 파일로 정한 단계, stage 는 held 때의 첫 미완료 기능 단계다
// 쓰기는 파일 옆 잠금 안에서 읽고 rename 으로 바꾼다(lib/board/board-unmatched.ts 와 같다). 훅과 사건 목록은 잠금 없이 읽는다(peekFollowState).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { isObject } from "../../core/json.ts"
import { makeParent, pathOf } from "../paths.ts"

export type LinkState = "pending" | "held" | "skipped" | "ignored" | "linked"
// commit 은 그 PR 의 머지 커밋이다. 설계 머지의 PR 나눔 표를 이 커밋에서 읽는다(옛 기록에는 없다)
export type LinkRecord = { state: LinkState; mergedAt: string; commit?: string; stages: string[]; reason?: string; detail?: string; stage?: string | null; notified: string | null }
export type FollowState = { cursor: string | null; since: Record<string, string>; prs: Record<string, Record<string, LinkRecord>> }

export const followStateFile = (repo: string): string => join(pathOf("state", repo), "board-follow.json")

function parse(text: string): FollowState {
  const body: unknown = JSON.parse(text)
  if (!isObject(body)) throw new Error("연결 기록이 객체가 아니다")
  const since = isObject(body.since) ? (body.since as Record<string, string>) : {}
  const prs = isObject(body.prs) ? (body.prs as FollowState["prs"]) : {}
  return { cursor: typeof body.cursor === "string" ? body.cursor : null, since: { ...since }, prs: { ...prs } }
}

const empty = (): FollowState => ({ cursor: null, since: {}, prs: {} })

// 잠금 없이 읽는다. 없으면 빈 기록이다. 깨진 파일은 던진다
export function peekFollowState(repo: string): FollowState {
  const file = followStateFile(repo)
  return existsSync(file) ? parse(readFileSync(file, "utf8")) : empty()
}

// 잠금 안에서 읽고 work 가 고친 기록을 쓴다. 깨진 파일은 덮지 않고 던진다
export function updateFollowState<T>(repo: string, work: (state: FollowState) => T): T {
  const file = followStateFile(repo)
  makeParent(file, repo)
  return withFileLock(file, () => {
    const state = existsSync(file) ? parse(readFileSync(file, "utf8")) : empty()
    const result = work(state)
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(state))
    renameSync(tmp, file)
    return result
  })
}

export function setRecord(state: FollowState, id: string, pr: string, record: LinkRecord): void {
  // 항목 id 는 보드 값이라 `__proto__` 같은 이름도 칸으로 둔다
  if (!Object.hasOwn(state.prs, id)) Object.defineProperty(state.prs, id, { value: {}, enumerable: true, configurable: true, writable: true })
  state.prs[id][pr] = record
}
