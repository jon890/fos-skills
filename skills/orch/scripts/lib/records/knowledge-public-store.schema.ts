// data/knowledge-public-repo/store.json 의 형식. 읽고 쓰는 곳은 lib/records/knowledge-public-store.ts 다.
// 받는 fos-skills 메인만 쓴다. 같은 폴더의 store.json.lock 잠금 안에서 임시 파일을 쓴 뒤 이름을 바꾼다.
// 같은 폴더의 `cache.git` 은 검색과 아침 묶음이 원격 기본 브랜치를 받아 두는 bare 저장소다(lib/records/knowledge-public-read.ts 의 publicCacheDir).
// `edits/` 에는 원고에서 뺀 고친 본문을 파일로 남긴다. 알림이 그 경로를 적는다(lib/records/knowledge-public-review.ts 의 tellLost).
// 근거는 docs/features/knowledge/knowledge-public-repo/design.md 의 「저장하는 데이터」 와 「실패와 일관성」 이다
import { isObject } from "../../core/json.ts"
import type { CandidateResult, PayloadCandidate, ReviewNote } from "../../core/knowledge-public.ts"

export const STORED = {
  path: "data/knowledge-public-repo/store.json",
  summary: "받은 공개 지식 후보마다의 결과, 묶음마다의 원고와 게시 PR, 요청마다의 회신 여부를 적는다.",
  cleanup: "명령이 지우지 않는다. 재전송을 앞 처리로 이어 가려고 종결한 후보도 남긴다.",
}

export type StoredCandidate = {
  // 보낸 저장소의 실경로. 요청 본문에 적힌 이름이 아니라 확인한 송신 저장소다
  source: string
  // 보낸 쪽 후보 id
  id: string
  // 후보 내용의 지문(core/knowledge-public.ts 의 candidateHash). 같은 id 가 다른 내용으로 다시 오면 충돌이다
  hash: string
  // 맡은 묶음의 열쇠
  bundle: string
  // 처음 받은 요청 번호
  request: number
  // 정해진 결과. 아직 진행 중이면 null
  result: CandidateResult | null
}

export type DraftFile = { path: string; text: string }

// 주제 하나의 대조 결과
export type TopicPlan = {
  // 문서 파일의 이름(확장자를 뺀 것). 기존 쪽 고침이면 고칠 쪽, 아니면 같은 주제의 기존 문서나 새 이름이다
  key: string
  topic: string
  // 공개 문서의 저장소 상대 경로
  path: string
  // 그 주제의 후보 id
  candidates: string[]
  // change 는 게시할 새 본문, existing 은 이미 반영, wait 는 같은 주제의 열린 PR 이나, 꼴을 읽지 못한 기존 문서가 고쳐지기를 기다린다
  action: "change" | "existing" | "wait"
  // existing 이면 반영한 문서와 커밋, wait 이면 기다리는 이유
  note: string
}

export type Draft = {
  // 원고를 다시 만들 때마다 오른다
  version: number
  // 게시할 내용의 지문. 빈 글이면 다음에 원고를 다시 만든다
  hash: string
  // 대조한 기준 브랜치의 커밋
  baseCommit: string
  topics: TopicPlan[]
  files: DraftFile[]
  // PR 의 제목과 본문
  title: string
  body: string
  // 확인 담당자가 읽었다는 기록. 확인 전이면 null
  review: ReviewNote | null
  // 사용자에게 보인 승인 카드. previewSha 는 그 카드 미리보기 파일의 SHA-256 이다. 카드를 올리기 전이면 null
  card: { id: string; version: number; previewSha: string } | null
}

// reserved 는 예정 브랜치를 적었다, ready 는 승인을 확인해 게시할 수 있다, pushed 는 브랜치를 올렸다, open 은 PR 을 열었다
export type PublishState = "reserved" | "ready" | "pushed" | "open" | "merged" | "closed"

export type Publish = {
  // 승인한 원고의 버전과 지문. 열린 PR 의 새 버전 게시를 되돌리면 지문은 빈 글이다. 올린 버전이 아니라서 같은 내용의 새 원고를 올린 것으로 보지 않게 한다
  version: number
  hash: string
  branch: string
  baseCommit: string
  // 올린 커밋. 만들기 전이면 null
  commit: string | null
  // PR 번호와 주소. 열기 전이면 null
  pr: number | null
  url: string | null
  state: PublishState
  mergeCommit: string | null
  // 머지 큐가 기준 브랜치 합치기를 청한 표시다. 게시 모듈이 같은 PR 에서 합친다(queue/steps/update.ts)
  wantBase?: boolean
  // 원격 브랜치에 올린 버전이 바꾸는 주제의 후보 id. PR 이 머지되거나 닫히면 이 후보만 닫는다
  candidates?: string[]
  // 다시 승인했지만 아직 push 하지 않은 버전의 후보 id. push 가 끝나면 candidates 로 옮긴다
  next?: string[]
}

export type StoredBundle = {
  // bundles 의 열쇠와 같다
  key: string
  // 보낸 저장소와 Run
  source: string
  run: string
  // 보낸 쪽 묶음 id
  bundle: string
  // 이 묶음을 실은 요청 번호
  requests: number[]
  // 이 묶음이 맡은 후보의 받은 내용
  candidates: PayloadCandidate[]
  draft: Draft | null
  publish: Publish | null
  // 고칠 때마다 오른다. 원격을 부른 뒤 결과를 쓸 때 다시 대조한다
  rev: number
  // 확인 담당자가 고친 본문(경로마다). 원고를 다시 만들어도 그 본문을 쓴다
  overrides?: Record<string, string>
  // 문서의 이름이 바뀌어 원고에서 뺀 고친 본문과 그 옛 경로. 같은 폴더의 edits/ 에 파일로 쓰고 로그에 알린 뒤 지운다
  lostEdits?: DraftFile[]
  // 기본 브랜치의 문서가 고쳐지기를 기다린다고 로그에 쓴 이유. 로그를 쓴 뒤에 적는다
  waitTold?: string[]
  // 게시 회차. PR 이 끝났는데 열린 후보가 남으면 다음 회차가 새 브랜치로 다시 게시한다. 없으면 1 이다
  round?: number
}

export type StoredRequest = {
  number: number
  // 묶음의 열쇠
  bundle: string
  // 후보의 열쇠
  candidates: string[]
  // 이 요청에서만 닫은 결과(공개 층이 아닌 후보, 충돌). 열쇠는 후보 id 이고 후보 기록의 결과보다 앞선다
  results: Record<string, CandidateResult>
  // 보낸 쪽에 회신했다
  replied: boolean
}

export type PublicStore = {
  version: 1
  // 열쇠는 `<출처 저장소>\0<후보 id>`. 같은 출처의 같은 후보는 앞 처리를 이어 쓴다(스펙 DECISION15). 내용이 다르면 충돌이다.
  // 종결한 후보와 결과는 아침 묶음 정리와 상관없이 지우지 않는다. 다른 날 같은 후보가 다시 와도 그 결과로 답한다
  candidates: Record<string, StoredCandidate>
  // 열쇠는 `<출처 저장소>\0<최초 묶음 id>`. 묶음 하나에 브랜치와 PR 하나를 둔다(스펙 DECISION9)
  bundles: Record<string, StoredBundle>
  // 열쇠는 받은 요청 번호
  requests: Record<string, StoredRequest>
  // 깨진 승인 파일을 알렸으면 그때의 읽기 오류. 이유가 바뀌면 다시 알리고, 파일을 읽을 수 있으면 지운다.
  // 파일 하나를 모든 묶음이 함께 써서 묶음이 아니라 여기에 둔다
  brokenApprovalsTold?: string
}

export function emptyStore(): PublicStore {
  return { version: 1, candidates: {}, bundles: {}, requests: {} }
}

// 버전이나 세 목록의 꼴이 다르면 null 이다. 읽는 쪽이 파일 이름을 붙여 던진다. 깨진 기록으로 게시하지 않으려는 것이다
export function parsePublicStore(value: unknown): PublicStore | null {
  if (!isObject(value) || value.version !== 1 || !isObject(value.candidates) || !isObject(value.bundles) || !isObject(value.requests)) return null
  return value as unknown as PublicStore
}
