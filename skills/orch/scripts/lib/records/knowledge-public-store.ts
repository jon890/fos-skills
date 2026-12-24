// 받는 fos-skills 의 공개 지식 처리 기록(<orch 루트>/data/knowledge-public-repo/store.json)을 잠금 안에서 읽고 쓴다.
// 근거는 docs/features/knowledge/knowledge-public-repo/design.md 의 「저장하는 데이터」 와 「실패와 일관성」 이다.
//
// 파일의 형식은 knowledge-public-store.schema.ts 가 정의한다.
// 쓰기는 같은 폴더의 store.json.lock 잠금 안에서 임시 파일 뒤 rename 이다. 원격 호출은 잠금 밖에서 하고 결과를 쓸 때 rev 를 다시 대조한다.

import { mkdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { candidateHash, type CandidateResult, type Payload, type PayloadCandidate } from "../../core/knowledge-public.ts"
import { publicDataDir } from "./knowledge-public-read.ts"
import { emptyStore, parsePublicStore, type Draft, type PublicStore, type StoredBundle, type StoredRequest } from "./knowledge-public-store.schema.ts"

export {
  emptyStore,
  type Draft,
  type DraftFile,
  type Publish,
  type PublishState,
  type PublicStore,
  type StoredBundle,
  type StoredCandidate,
  type StoredRequest,
  type TopicPlan,
} from "./knowledge-public-store.schema.ts"

export function storeFile(repo: string): string {
  return join(publicDataDir(repo), "store.json")
}

export const candidateKey = (source: string, id: string) => `${source}\0${id}`
export const bundleKey = (source: string, bundle: string) => `${source}\0${bundle}`

// 깨진 기록은 예외다. 공개 경로는 깨진 기록으로 게시하지 않는다(설계 「호환과 배포」)
export function readStore(repo: string): PublicStore {
  const file = storeFile(repo)
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyStore()
    throw e
  }
  const store = parsePublicStore(JSON.parse(text))
  if (!store) throw new Error(`${file}: 공개 처리 기록 꼴이 다르다`)
  return store
}

function writeStore(repo: string, store: PublicStore): void {
  const file = storeFile(repo)
  mkdirSync(resolve(file, ".."), { recursive: true })
  writeFileAtomic(file, `${JSON.stringify(store, null, 2)}\n`)
}

// 잠금 안에서 읽고 고친다. work 가 돌려준 값을 낸다. 기록이 바뀌었을 때만 쓴다
export function updateStore<T>(repo: string, work: (store: PublicStore) => T): T {
  const file = storeFile(repo)
  mkdirSync(resolve(file, ".."), { recursive: true })
  return withFileLock(file, () => {
    const store = readStore(repo)
    const before = JSON.stringify(store)
    const result = work(store)
    if (JSON.stringify(store) !== before) writeStore(repo, store)
    return result
  })
}

// ── 수신 등록(순수 판정) ──

export type Registered = { kind: "created"; bundle: string; fresh: string[]; referenced: string[]; conflicts: string[] } | { kind: "existing"; bundle: string }

// 받은 요청을 기록에 넣는다. excluded 는 받기 전에 닫은 후보(공개 층 아님 같은 것)다.
//   같은 출처의 같은 후보가 같은 내용이면 앞 처리를 참조한다(새 PR 을 열지 않는다)
//   같은 후보 id 가 다른 내용이면 앞 기록을 그대로 두고 이 요청에서만 충돌로 닫는다
//   새 후보는 이 묶음이 맡는다
export function registerRequest(store: PublicStore, input: { number: number; payload: Payload; excluded: Record<string, CandidateResult> }): Registered {
  const { payload } = input
  const source = payload.source.repo
  const key = bundleKey(source, payload.bundle)
  if (store.requests[String(input.number)]) return { kind: "existing", bundle: store.requests[String(input.number)].bundle }
  const request: StoredRequest = { number: input.number, bundle: key, candidates: [], results: { ...input.excluded }, replied: false }
  const fresh: string[] = []
  const referenced: string[] = []
  const conflicts: string[] = []
  const owned: PayloadCandidate[] = []
  for (const c of payload.candidates) {
    if (input.excluded[c.id]) continue
    const ck = candidateKey(source, c.id)
    const hash = candidateHash(c)
    const before = store.candidates[ck]
    request.candidates.push(ck)
    if (before && before.hash !== hash) {
      conflicts.push(c.id)
      request.results[c.id] = { status: "excluded", note: "같은 후보 id 의 내용이 앞 처리와 다르다. 새 후보로 다시 보낸다" }
      continue
    }
    if (before) {
      referenced.push(c.id)
      continue
    }
    store.candidates[ck] = { source, id: c.id, hash, bundle: key, request: input.number, result: null }
    owned.push(c)
    fresh.push(c.id)
  }
  const bundle = store.bundles[key]
  if (bundle) {
    if (!bundle.requests.includes(input.number)) bundle.requests.push(input.number)
    bundle.candidates.push(...owned)
    if (owned.length) bundle.rev += 1
  } else {
    store.bundles[key] = { key, source, run: payload.source.run, bundle: payload.bundle, requests: [input.number], candidates: owned, draft: null, publish: null, rev: 1 }
  }
  store.requests[String(input.number)] = request
  return { kind: "created", bundle: key, fresh, referenced, conflicts }
}

// 요청의 후보마다 정해진 결과. 이 요청에서 닫은 결과가 앞서고, 없으면 후보 기록의 결과다. 아직 없으면 빠진다
export function requestResults(store: PublicStore, number: number): Map<string, CandidateResult> {
  const request = store.requests[String(number)]
  const out = new Map<string, CandidateResult>()
  if (!request) return out
  for (const [id, r] of Object.entries(request.results)) out.set(id, r)
  for (const ck of request.candidates) {
    const c = store.candidates[ck]
    if (c && !out.has(c.id) && c.result) out.set(c.id, c.result)
  }
  return out
}

// 요청의 모든 후보에 결과가 있는지. 하나라도 진행 중이면 요청을 열어 둔다(스펙 REQ9)
export function requestSettled(store: PublicStore, number: number): boolean {
  const request = store.requests[String(number)]
  if (!request) return false
  const results = requestResults(store, number)
  const ids = new Set([...Object.keys(request.results), ...request.candidates.map((ck) => store.candidates[ck]?.id).filter((x): x is string => !!x)])
  return [...ids].every((id) => results.has(id))
}

// 묶음이 맡은 후보 가운데 결과가 없는 것
export function openCandidates(store: PublicStore, bundle: StoredBundle): PayloadCandidate[] {
  return bundle.candidates.filter((c) => !store.candidates[candidateKey(bundle.source, c.id)]?.result)
}

export function closeCandidate(store: PublicStore, bundle: StoredBundle, id: string, result: CandidateResult): void {
  const c = store.candidates[candidateKey(bundle.source, id)]
  if (c && !c.result) {
    c.result = result
    bundle.rev += 1
  }
}

// 예정했거나 승인했지만 아직 올리지 않은 게시를 되돌린다. 열린 PR 의 새 버전이었으면 PR 기록은 두어 결과를 계속 읽는다.
// 올린 버전이 아니므로 지문을 비운다. 그래야 새 원고가 같은 내용이어도 올린 것으로 보지 않는다
export function releasePublish(bundle: StoredBundle): void {
  const pub = bundle.publish
  if (!pub) return
  if (pub.pr === null) {
    bundle.publish = null
    return
  }
  Object.assign(pub, { state: "open", hash: "", commit: null, wantBase: false })
  delete pub.next
}

// 머지 큐와 상주 루프의 자동 최신화가 공개 PR 을 직접 갱신하지 않고 게시 모듈에 맡긴다. 그 브랜치의 묶음이 없으면 false 다
export function requestBaseMerge(repo: string, branch: string): "requested" | "pending" | "unknown" {
  return updateStore(repo, (store) => {
    const b = Object.values(store.bundles).find((x) => x.publish?.branch === branch)
    if (!b?.publish) return "unknown" as const
    if (b.publish.wantBase) return "pending" as const
    b.publish.wantBase = true
    b.rev += 1
    return "requested" as const
  })
}

// 원고가 바꾸는 주제의 후보 id
export function changedCandidates(draft: Pick<Draft, "topics">): string[] {
  return draft.topics.filter((t) => t.action === "change").flatMap((t) => t.candidates)
}
