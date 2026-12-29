// store/board/issues.json 의 형식. 읽고 쓰는 곳은 lib/board/issues.ts 다. 설계: docs/features/orch/issue-tracking/design.md 「이슈 기록」.
// 기록 하나를 읽고 판단하고 GitHub 를 부르는 동안 store/board/handoffs/.lock 을 잡는다. 옆 파일에 쓰고 rename 한다.
import { issueKey, mergedComment, mergedPrNumbers, type PublicText, type Skip } from "../../core/issue-text.ts"

export const STORED = {
  path: "store/board/issues.json",
  summary: "보드 항목과 GitHub 이슈의 연결, 조건으로 닫기의 시작 표시, 이슈를 닫은 기록, 이슈 기능을 켜기 전부터 있던 항목을 적는다.",
  cleanup: "연결과 닫은 기록은 지우지 않는다. 재실행에서 중복 댓글과 닫기를 막는다. `baseline` 의 저장소 값은 `issues.enabled` 를 거짓으로 바꾸거나 지울 때 지운다.",
}

// creating(토큰을 적고 만들기를 불렀다) → prepared(이슈가 있고 보드에 아직 적지 않았다) → linked(보드에 적었다).
// skipped 는 연결을 보류한 항목, handed-off 는 인계로 내린 항목이다. closed 는 옛 기록에만 있고 읽을 때 closures 로 옮긴다
export type IssueState = "creating" | "prepared" | "linked" | "skipped" | "closed" | "handed-off"

// 건너뜀과 실패의 이유. text 는 이유 글이고, 이 글이 같으면 다시 알리지 않는다.
// kind 가 temporary 면 다음 틱에 다시 판단한다. permanent 면 retry 가 정한 때만 다시 판단한다.
// retry: spec(스펙 해시가 바뀜), words(비공개 낱말 목록이 생김), never(`orch board issue` 로만 다시 판단)
export type Reason = Skip & { text: string; retry?: "spec" | "words" | "never" }

// 지시서나 보드 항목의 제목. 옛 기록에는 지시서의 배경 첫 줄(background)도 있지만 이슈에 쓰지 않는다
export type IssueText = { title: string }

// 보드 항목 하나의 연결과 마지막으로 본 상태. 시각은 모두 ISO 8601 UTC 다
export type IssueRecord = {
  // 보드 항목 id. 띄우기에서 id 를 정하지 못했으면 null 이고 보드에 등록한 뒤 채운다
  item: string | null
  // 기능 폴더와 그 저장소의 실경로
  feature: { repo: string; folder: string } | null
  // 이슈 주소. 만들기 전에는 null
  issue: string | null
  // task 는 업무 참조로 연결한 항목, explicit 은 명시 연결, 생성, 기존 이슈 칸의 채택이다. 없으면 explicit 으로 읽는다.
  // 보드 이슈 칸을 쓰기 전에 저장해 중간 실패 뒤에도 같은 출처로 연결을 마친다
  source?: "task" | "explicit"
  // 연결 당시 저장소 실경로. 기능 폴더가 없는 항목도 설정과 이슈 범위를 다시 확인할 수 있게 적는다
  repo?: string
  // 다시 확인할 지시서의 이슈 후보. 연결이나 우선하는 명시 연결이 확인되면 지운다
  taskRef?: string[]
  // 만들 때 본문 표지에 넣은 값. 응답을 놓친 다음 시도가 이 값으로 이미 만든 이슈를 찾는다
  token: string | null
  state: IssueState
  reason: Reason | null
  // 마지막으로 읽은 스펙의 해시
  specSha: string | null
  // 연결하기 전까지 남긴다
  launchText?: IssueText
  // 띄운 지시서의 공개용 칸. 만들기가 뒤로 밀려도 같은 글로 만들게 연결하기 전까지 남긴다
  publicText?: PublicText
  // 기본 브랜치에서 스펙을 찾은 뒤 이슈 본문에 링크를 더한다
  pendingSpecLink?: true
  // 마지막으로 본 항목 상태
  lastStatus: string | null
  // 마지막으로 본 보드의 `merged-pr` 칸과 `feature-final-pr` 칸
  mergedPrs: string | null
  finalPr: string | null
  // 보드에서 항목이 없다고 본 연속 틱 수. 2 까지만 센다. 두 틱 연속 없을 때만 삭제로 본다
  missing: number
  // 연결한 뒤 보드의 이슈 칸이 이 이슈와 달라졌다(다른 이슈로 바꿨거나 비웠다). 이 이슈를 닫을지 정할 때 이 기록은 빼고 남은 연결만 본다.
  // 보드가 이 이슈로 돌아오면 지운다. 옛 기록에는 없다
  detached?: true
  // 옛 항목이 없어진 이 이슈를 다시 연결하려다 다른 쪽이 맡고 있어 거절됐다. 다른 칸은 거절되기 전 그대로다.
  // 옛 항목이 끝나지 않고 없어졌다는 이유로는 이슈를 닫지 않는다. 연결하면 지운다. 옛 기록에는 없다
  refused?: true
  // Project 에 넣은 결과. 설정이 없거나 이미 연결된 이슈를 받아들인 항목이면 none, 아직 넣어 보지 않았으면 null
  project: "added" | "failed" | "none" | null
  // 연결한 요청 번호
  request: number | null
  // 보드 칸을 적은 시각
  linkedAt: string | null
  // 이 이슈를 연결한 보드 항목의 createdAt 글. 지금 보드의 항목과 다르면 옛 항목이 없어지고 같은 id 로 새로 올린 것이다.
  // 항목에 createdAt 이 없었으면 빈 글이다. 옛 기록에는 없고, 이슈가 그대로인 항목을 볼 때 채운다
  itemCreatedAt?: string
  // 만들고도 보드에 연결되지 않은 이슈를 이미 알렸다
  orphanNotified?: boolean
  // 옛 기록의 칸. 완료 닫기의 PR 목록 댓글을 이미 달아, 닫기가 실패해 다시 할 때 또 달지 않으려고 적었다. 읽을 때 closures 로 옮긴다
  closeCommented?: boolean
  createdAt: string
  // 연결 단계가 기록을 저장한 시각. 루프가 마지막으로 본 상태(lastStatus, missing 등)만 고칠 때는 바꾸지 않는다
  updatedAt: string
}

// 이슈 하나를 닫은 기록. 연결 항목 목록은 여기 적지 않고 items 와 지금 보드에서 그때마다 찾는다
type Closure = {
  // 이슈를 닫았다
  closed?: boolean
  // 닫는 이유
  reason?: "completed" | "not planned"
  // 완료 댓글. token 은 댓글 끝 표지(`<!-- orch-issue-close <token> -->`)의 값, login 은 쓴 계정, id 는 GitHub 댓글 id 다. 쓰기 결과를 확인하기 전에는 id 가 없다
  comment?: { token: string; login: string; id?: number }
  // 옛 기록에서 옮긴 표지 없는 완료 댓글이 있다. legacyBodies 는 그 댓글을 찾을 본문이다. 표지를 붙이면 둘 다 지운다
  legacyComment?: boolean
  legacyBodies?: string[]
  // 마지막으로 알린 보류 이유 줄. 같은 줄은 다시 알리지 않고, 닫으면 지운다
  hold?: string
  // 사람이 다시 연 뒤 새 완료 근거로 닫은 기록. 열쇠는 다시 연 사건의 GitHub 노드 id 다. 위의 칸은 모두 첫 닫기의 기록이다
  again?: Record<string, Reclosure>
}

type Reclosure = {
  // 닫기에 쓴 본문 개정(`<노드 id>@<개정 시각>`). 다시 열리면 이 근거로 닫지 않는다
  evidence: string[]
  // 완료 근거 댓글. 뜻은 Closure.comment 와 같다
  comment: { token: string; login: string; id?: number }
  // 이슈를 닫았다
  closed?: boolean
}

export type IssuesData = {
  // 조건으로 닫기의 첫 답을 받은 목록 번호. 답 파일이 사라져도 앞선 완료 닫기로 돌아가지 않는다
  conditionsStarted?: string
  // 저장소와 생성 범위별 기존 항목 id 목록. 이슈 설정을 켠 순간의 목록이고 이 항목에는 이슈를 자동으로 만들지 않는다.
  // 설정을 명령 밖에서 켰으면 처음 필요할 때의 목록이다. `orch board issue` 와 분배는 이 목록을 보지 않고 만든다.
  // 열쇠는 생성 범위가 feature 면 저장소 실경로, all 이면 `all:<저장소 실경로>` 다
  baseline: Record<string, string[]>
  // 열쇠는 보드 항목 id 다. 등록 전에는 기능 열쇠(`feature:<저장소>#<폴더>`), 이슈 열쇠(`issue:<저장소>#<이슈 참조>`)나 지시서의 저장소와 원본 경로로 구분하고, id 를 알게 되면 옮긴다(linkPreparedIssue).
  // 이슈 번호가 같아도 서로 다른 지시서의 준비 기록을 덮어쓰지 않는다
  items: Record<string, IssueRecord>
  // 열쇠는 저장소 이름을 소문자로 맞춘 `<owner>/<repo>#<번호>` 다
  closures: Record<string, Closure>
}

export const emptyIssues = (): IssuesData => ({ baseline: {}, items: {}, closures: {} })

// 객체가 아니면 null 이고 읽는 쪽이 던진다. 없는 칸은 빈 값이다. 항목의 칸은 확인하지 않는다.
// 옛 closed 와 closeCommented 는 closures 로 옮긴다. 받은 값의 기록을 그 자리에서 고친다
export function parseIssues(value: unknown): IssuesData | null {
  const data = value as Partial<IssuesData>
  if (!data || typeof data !== "object") return null
  const result: IssuesData = { ...(data.conditionsStarted ? { conditionsStarted: data.conditionsStarted } : {}), baseline: data.baseline ?? {}, items: data.items ?? {}, closures: data.closures ?? {} }
  for (const rec of Object.values(result.items)) {
    const key = issueKey(rec.issue)
    if (!key) continue
    rec.source ??= "explicit"
    if (rec.state !== "closed" && !rec.closeCommented) continue
    const closure = (result.closures[key] ??= {})
    if (rec.state === "closed") {
      closure.closed = true
      rec.state = "linked"
    }
    if (rec.closeCommented && !closure.comment) {
      closure.legacyComment = true
      if (rec.mergedPrs) {
        const body = mergedComment(mergedPrNumbers(rec.mergedPrs))
        closure.legacyBodies = [...new Set([...(closure.legacyBodies ?? []), body])]
      }
    }
    delete rec.closeCommented
  }
  return result
}
