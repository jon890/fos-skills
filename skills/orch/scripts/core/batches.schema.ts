// store/merge/batches/<묶음 id>.json 의 형식. 읽고 쓰는 곳은 lib/queue/batch-store.ts 다(설계 docs/features/merge/batch-merge/design.md 의 「묶음 기록」).
// 파일 하나가 `orch queue merge --batch` 로 한 번 맡긴 PR 전체를 맡는다. 맡긴 PR 이 네 개보다 많거나 실패해서 나누면 한 파일에서 묶음 PR 을 여러 번 만든다.
// core 의 순수 함수(원인 판단, 나누기)도 이 타입을 쓰므로 lib 가 아니라 core 에 둔다.
import { isObject } from "./json.ts"

export const STORED = {
  path: "store/merge/batches/<묶음 id>.json",
  summary: "여러 PR 을 한 번의 CI 로 머지하려고 맡긴 PR 들의 HEAD, 남은 검사 순서, 지금 묶음의 단계와 남은 뒤처리를 적는다.",
  cleanup: "뒤처리, 알림, 쓰지 않는 묶음 PR 정리가 모두 끝나고 적힌 PR 이 모두 닫히거나 HEAD 가 바뀐 뒤 지운다.",
}

export const BATCH_VERSION = 1

// 파일 이름과 임시 브랜치 이름에 함께 쓰는 글자만 받는다
export const BATCH_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/

// waiting  기다림. 맡김을 받았거나 앞 묶음을 끝내고 다음 묶음을 만들기 전이다. current 가 null 이다
// checking 검사 중. 임시 브랜치를 push 하기 전에 적는다
// merging  머지 요청. 묶음 PR 의 머지를 부르기 전에 적는다
// merged   머지됨. 묶음 PR 의 머지를 확인한 때 적는다. 뒤처리가 남았다
export const BATCH_PHASES = ["waiting", "checking", "merging", "merged"] as const
export type BatchPhase = (typeof BATCH_PHASES)[number]

// 시각은 모두 ISO 8601 UTC, 커밋은 40자다
export type Batch = {
  version: typeof BATCH_VERSION
  // 묶음 id. 파일 이름과 같아야 읽는다
  id: string
  // `<host>/<owner>/<repo>`. 소문자다
  repository: string
  // 머지할 기본 브랜치
  base: string
  // 맡긴 시각
  createdAt: string
  // 맡긴 Run. 큐가 꺼진 뒤 상주 루프가 빠진 이유를 보낼 곳이다. 모르면 null 이다
  run: string | null
  // 이 기록을 처리하는 큐 프로세스. 처리하는 큐가 없으면 null 이다
  owner: BatchOwner | null
  // 주인이 죽은 것을 보고 `--batch-resume` 안내를 보낸 시각. 주인이 바뀌면 null 로 되돌린다
  resumeNotifiedAt: string | null
  phase: BatchPhase
  // 지금 단계를 시작한 시각
  phaseSince: string
  // 맡긴 순서의 구성 PR. 빠졌거나 머지된 PR 도 남긴다
  members: BatchMember[]
  // 남은 검사 순서. 한 칸이 함께 검사할 PR 번호의 목록이고 앞 칸부터 검사한다. 지금 묶음(current)의 PR 은 들지 않는다
  pending: number[][]
  // 지금 묶음의 묶음 PR
  current: BatchPull | null
  // 지난 묶음 PR. 머지된 것과 쓰지 않아 닫아야 할 것이며 정리(cleanup)가 끝나도 기록을 지울 때까지 남긴다
  past: BatchPull[]
  // 기본 브랜치가 정상이라는 증거. 혼자 실패한 PR 때문이라고 적을 수 있는지 정한다
  evidence: BatchEvidence[]
  // 묶기를 멈춘 이유. 기본 브랜치가 깨졌거나 깨졌을 수 있을 때다. 멈추지 않았으면 null 이다
  stopped: BatchNotice | null
}

export type BatchOwner = {
  pid: number
  // 프로세스의 시작 시각과 명령줄(lib 의 identity 함수가 준 글). pid 를 다시 받은 다른 프로세스와 가린다
  identity: string
}

// 한 번만 보내는 알림. notifiedAt 이 null 이면 아직 보내지 않았다
export type BatchNotice = { reason: string; at: string; notifiedAt: string | null }

export type BatchMember = {
  pr: number
  // PR 의 HEAD 브랜치
  branch: string
  // 맡긴 HEAD. 이 커밋만 머지하고, HEAD 가 바뀌면 묶음에서 뺀다
  head: string
  // 맡길 때 Draft 였는가. Ready 로 맡긴 PR 이 Draft 로 바뀌면 묶음에서 뺀다
  draft: boolean
  // 이 PR 의 마무리(queue/finish-pr.ts)에 넘길 인자. 이어받은 큐가 마무리를 다시 띄울 때 쓴다
  finishArgs: string[]
  // 마무리가 머지를 기다리는 기한을 재기 시작한 시각. 묶음을 바꿀 때마다 다시 적는다. 마무리를 띄우지 않았으면 null 이다
  finishSince: string | null
  // 묶음에서 뺀 이유. 빼지 않았으면 null 이다
  removed: BatchRemoval | null
  // 혼자 검사했는데도 CI 가 실패한 기록. 증거 없이 둘이 되면 묶기를 멈춘다. 없으면 null 이다
  failedAlone: BatchFailure | null
  // `before-merge` 를 마친 때의 HEAD. 구성 PR 과 묶음 PR 의 HEAD 가 모두 같으면 다시 내지 않는다. 내지 않았으면 null 이다
  beforeMerge: { head: string; batchHead: string; at: string } | null
  // GitHub 에서 이 PR 이 머지됨을 확인한 때와 머지 커밋. 확인하기 전에는 null 이다. 커밋을 읽지 못했으면 commit 이 null 이다
  merged: { commit: string | null; at: string } | null
  // 묶음 PR 을 머지하고 10분이 지나도 이 PR 이 열려 있어 BATCH-OPEN 을 보낸 시각. 보내지 않았으면 null 이다
  openNotifiedAt: string | null
  // 묶음 PR 을 머지한 뒤 이 PR 이 머지됨이 되지 않고 닫힌 것을 확인한 때. 더 기다리지 않는다. 그런 일이 없으면 null 이다
  closedAt: string | null
  // `after-merge` 를 낸 때와 마친 때. endedAt 이 null 이면 도는 중이거나 도중에 꺼진 것이다. 핸들러가 없어도 시작과 끝을 적는다. 아직 거기까지 가지 않았으면 null 이다
  afterMerge: { startedAt: string; endedAt: string | null } | null
  // 원격 브랜치 정리를 마친 시각. 남길 브랜치라 지우지 않기로 했어도 적는다. 마치기 전에는 null 이다
  branchCleanedAt: string | null
}

export type BatchRemoval = BatchNotice & {
  // ci 는 묶음의 CI 나 합친 사본 검사 때문이다. 기본 브랜치가 정상이라는 증거를 기다려 묶음이 끝날 때 알린다. other 는 바로 알린다
  cause: "ci" | "other"
  // 함께면 실패해서 빠졌을 때 먼저 머지된 앞 PR 번호. 이유에 함께 적는다
  after: number[]
}

export type BatchFailure = {
  // 실패한 체크 이름
  checks: string[]
  // 그 묶음 PR 을 만든 기준 커밋
  baseCommit: string
  at: string
}

export type BatchPull = {
  // 임시 브랜치. `orch/batch/` 로 시작한다(core/batch.ts 의 BATCH_BRANCH_PREFIX)
  branch: string
  // 묶음 PR 번호. 브랜치만 push 하고 PR 을 열기 전에는 null 이다
  pr: number | null
  // 묶음에 든 구성 PR 번호. 합친 순서다
  prs: number[]
  // 합친 커밋. push 하기 전에 적는다. 이 커밋의 CI 만 이 묶음의 결과로 보고, 머지할 때도 이 커밋을 지정한다
  head: string
  // 합친 결과의 tree. 내용이 같은 묶음의 통과를 증거로 쓸 때 비교한다
  tree: string
  // 임시 브랜치를 만든 기준 브랜치의 커밋
  baseCommit: string
  createdAt: string
  // 실패한 잡을 다시 돌린 Actions 실행 번호와 때. 묶음 PR 의 커밋마다 한 번만 돌린다. 돌리지 않았으면 null 이다
  rerun: { runs: number[]; at: string } | null
  // 묶음 PR 의 머지를 확인한 때와 머지 커밋. 머지하지 않았으면 null 이다. BATCH-OPEN 의 10분은 이때부터 잰다
  merged: { commit: string; at: string } | null
  // 묶음 PR 을 치운 자리. 머지된 묶음 PR 은 브랜치만 지운다. 마치지 않은 일은 null 이다
  cleanup: { ciCancelledAt: string | null; closedAt: string | null; branchDeletedAt: string | null }
}

export type BatchEvidence = {
  // base-check 는 기준 커밋에서 같은 체크가 성공한 것, batch 는 그 커밋 위에 만든 다른 묶음의 통과, same-content 는 내용이 같은 묶음의 통과다
  kind: "base-check" | "batch" | "same-content"
  baseCommit: string
  // 성공한 체크 이름. 건너뛴 체크는 넣지 않는다
  checks: string[]
  // 통과한 묶음 PR. base-check 면 null 이다
  pr: number | null
  at: string
}

// 틀린 자리와 까닭. 맞으면 null 이다
type Check = (value: unknown, at: string) => string | null

const is =
  (test: (value: unknown) => boolean, what: string): Check =>
  (value, at) =>
    test(value) ? null : `${at} 칸이 틀렸다(${what})`

const text = is((value) => typeof value === "string" && value !== "", "비지 않은 문자열")
const flag = is((value) => typeof value === "boolean", "참거짓")
const number = is((value) => Number.isInteger(value) && (value as number) > 0, "1 이상의 정수")
const commit = is((value) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value), "소문자 커밋 40자")
const time = is((value) => typeof value === "string" && !Number.isNaN(Date.parse(value)), "시각")
const oneOf = (names: readonly string[]): Check => is((value) => names.includes(value as string), `${names.join(", ")} 가운데 하나`)

const orNull =
  (check: Check): Check =>
  (value, at) =>
    value === null ? null : check(value, at)

const listOf =
  (check: Check): Check =>
  (value, at) => {
    if (!Array.isArray(value)) return `${at} 칸이 틀렸다(목록)`
    for (const [i, one] of value.entries()) {
      const problem = check(one, `${at}[${i}]`)
      if (problem) return problem
    }
    return null
  }

// 칸이 하나라도 빠지면 틀린 것이다. T 의 칸을 모두 적게 해 타입에만 더하고 검사를 빠뜨리는 일을 막는다
const shape =
  <T extends object>(fields: { [K in keyof Required<T>]: Check }): Check =>
  (value, at) => {
    if (!isObject(value)) return `${at || "기록"} 칸이 틀렸다(객체)`
    for (const [name, check] of Object.entries(fields) as [string, Check][]) {
      const problem = check(value[name], at ? `${at}.${name}` : name)
      if (problem) return problem
    }
    return null
  }

const notice = { reason: text, at: time, notifiedAt: orNull(time) }
const pull = shape<BatchPull>({
  branch: text,
  pr: orNull(number),
  prs: listOf(number),
  head: commit,
  tree: commit,
  baseCommit: commit,
  createdAt: time,
  rerun: orNull(shape<NonNullable<BatchPull["rerun"]>>({ runs: listOf(number), at: time })),
  merged: orNull(shape<NonNullable<BatchPull["merged"]>>({ commit, at: time })),
  cleanup: shape<BatchPull["cleanup"]>({ ciCancelledAt: orNull(time), closedAt: orNull(time), branchDeletedAt: orNull(time) }),
})
const member = shape<BatchMember>({
  pr: number,
  branch: text,
  head: commit,
  draft: flag,
  finishArgs: listOf(is((value) => typeof value === "string", "문자열")),
  finishSince: orNull(time),
  removed: orNull(shape<BatchRemoval>({ ...notice, cause: oneOf(["ci", "other"]), after: listOf(number) })),
  failedAlone: orNull(shape<BatchFailure>({ checks: listOf(text), baseCommit: commit, at: time })),
  beforeMerge: orNull(shape<NonNullable<BatchMember["beforeMerge"]>>({ head: commit, batchHead: commit, at: time })),
  merged: orNull(shape<NonNullable<BatchMember["merged"]>>({ commit: orNull(commit), at: time })),
  openNotifiedAt: orNull(time),
  closedAt: orNull(time),
  afterMerge: orNull(shape<NonNullable<BatchMember["afterMerge"]>>({ startedAt: time, endedAt: orNull(time) })),
  branchCleanedAt: orNull(time),
})
const batch = shape<Batch>({
  version: is((value) => value === BATCH_VERSION, `아는 값은 ${BATCH_VERSION}`),
  id: is((value) => typeof value === "string" && BATCH_ID.test(value), "묶음 id"),
  repository: text,
  base: text,
  createdAt: time,
  run: orNull(text),
  owner: orNull(shape<BatchOwner>({ pid: number, identity: text })),
  resumeNotifiedAt: orNull(time),
  phase: oneOf(BATCH_PHASES),
  phaseSince: time,
  members: listOf(member),
  pending: listOf(listOf(number)),
  current: orNull(pull),
  past: listOf(pull),
  evidence: listOf(shape<BatchEvidence>({ kind: oneOf(["base-check", "batch", "same-content"]), baseCommit: commit, checks: listOf(text), pr: orNull(number), at: time })),
  stopped: orNull(shape<BatchNotice>(notice)),
})

export type ParsedBatch = { ok: true; batch: Batch } | { ok: false; error: string }

// 칸이 하나라도 틀리면 읽지 않는다. 모르는 값을 기본값으로 채우면 확인하지 않은 커밋을 머지하거나 뒤처리를 빠뜨린다
export function checkBatch(value: unknown, id: string): ParsedBatch {
  const problem = batch(value, "")
  if (problem) return { ok: false, error: problem }
  const found = value as Batch
  if (found.id !== id) return { ok: false, error: "다른 묶음의 기록이다" }
  if ((found.phase === "waiting") !== (found.current === null)) return { ok: false, error: `단계(${found.phase})와 current 가 맞지 않는다` }
  const known = new Set(found.members.map((one) => one.pr))
  if (known.size !== found.members.length) return { ok: false, error: "members 에 같은 PR 이 둘이다" }
  const used = [...found.pending.flat(), ...(found.current?.prs ?? [])]
  const stranger = used.find((pr) => !known.has(pr))
  if (stranger !== undefined) return { ok: false, error: `members 에 없는 PR 이다: ${stranger}` }
  if (new Set(used).size !== used.length) return { ok: false, error: "검사할 순서에 같은 PR 이 둘이다" }
  return { ok: true, batch: found }
}

export function parseBatch(raw: string, id: string): ParsedBatch {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return { ok: false, error: "JSON 이 아니다" }
  }
  return checkBatch(data, id)
}

export const renderBatch = (value: Batch): string => `${JSON.stringify(value, null, 2)}\n`
