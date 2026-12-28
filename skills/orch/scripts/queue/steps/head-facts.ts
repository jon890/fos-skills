// 머지 큐와 머지 전 검사가 PR 마다 되풀이해 읽던 바뀐 파일, 최근 커밋, Actions 실행의 종류를 기억한 값에서 준다.
//
// 열쇠는 PR 번호와 HEAD 다. 바뀐 파일과 커밋은 기준 브랜치가 앞서거나 바뀌면 이미 들어간 것이 빠질 수 있어 기준 브랜치의 커밋도 같아야 한다. 그 커밋은 git ls-remote 로 읽어 API 한도를 쓰지 않는다.
// 맞는 값이 없으면 이 큐의 PR 을 묶어 GraphQL 한 번으로 읽는다(lib/queue/head-facts.ts). 뒤 PR 은 그 응답을 쓴다. 다른 큐와 머지 전 검사도 파일로 나눠 쓴다.
// 여기 함수가 null 이면 기억한 값도 묶음 조회도 쓰지 못한 것이고, 부르는 쪽(rest.ts, migrations.ts)이 지금처럼 REST 로 읽는다. GraphQL 한도에 걸려도 같다.
// github.com 에서만 쓴다. 회사용 서버의 조회는 바꾸지 않는다.
// 머지 직전 확인은 여기를 거치지 않는다. 체크, 충돌 여부, 라벨, Draft 처럼 HEAD 가 그대로여도 바뀌는 값은 기억하지 않는다.

import { GhRateLimit } from "../../lib/github/gh.ts"
import type { HeadFacts, HeadFile, HeadRunFact, RepoRef } from "../../lib/github/types.ts"
import { FACTS_BATCH, factsKey, readHeadFacts, storedFacts, storeFacts, type HeadRead } from "../../lib/queue/head-facts.ts"
import type { StepState } from "./model.ts"
import { git } from "./runtime.ts"

// 묶음 조회가 실패하면 이 시간 동안 다시 묻지 않는다. 그동안 REST 로 읽는다
const RETRY_MS = 5 * 60_000
// 기준 브랜치의 커밋을 이어 쓰는 시간. PR 하나를 판정하는 동안 같은 것을 여러 번 묻지 않게 한다. 이 큐가 PR 을 머지하면 바로 다시 읽는다
const TIP_MS = 10_000

const repoOf = (state: StepState): string => state.repoDir || state.o.repo
export const batchesFacts = (ref: RepoRef | null): ref is RepoRef => ref?.host === "github.com"

function lookup(state: StepState, ref: RepoRef): (n: number | string) => HeadFacts | undefined {
  const stored = storedFacts(repoOf(state))
  // 다른 프로세스가 더 새 HEAD 를 적었을 수 있어 파일을 먼저 본다
  return (n) => stored[factsKey(ref, n)] ?? state.headFacts.get(String(n))
}

function remember(state: StepState, ref: RepoRef, rows: [number | string, HeadFacts][]): void {
  for (const [n, facts] of rows) state.headFacts.set(String(n), facts)
  storeFacts(repoOf(state), Object.fromEntries(rows.map(([n, facts]) => [factsKey(ref, n), facts])))
}

// 큐의 PR 여럿을 지금 값으로 읽고 적는다. 읽지 못하면 null 이다
export function fetchFacts(state: StepState, ref: RepoRef | null, numbers: readonly number[]): Map<number, HeadRead> | null {
  if (!batchesFacts(ref) || Date.now() < state.headFactsRetryAt) return null
  const failed = () => {
    state.headFactsRetryAt = Date.now() + RETRY_MS
    return null
  }
  try {
    const got = readHeadFacts(repoOf(state), ref, numbers)
    if (!got.ok) return failed()
    remember(
      state,
      ref,
      [...got.value].flatMap(([n, { facts }]) => (facts ? [[n, facts] as [number, HeadFacts]] : [])),
    )
    return got.value
  } catch (error) {
    if (error instanceof GhRateLimit) return failed()
    throw error
  }
}

function baseTip(state: StepState, base: string): string | null {
  const known = state.baseTips.get(base)
  const merged = state.merged.length
  if (known && known.merged === merged && Date.now() - known.at < TIP_MS) return known.sha
  const done = git("ls-remote", "origin", `refs/heads/${base}`)
  const sha = done.code === 0 ? done.stdout.split("\t")[0].trim() : ""
  if (!sha) return null
  state.baseTips.set(base, { sha, at: Date.now(), merged })
  return sha
}

// 지금 PR(state.p)의 값. tip 을 주면 기준 브랜치와 그 커밋도 맞는 것만 준다
function current(state: StepState, ref: RepoRef | null, tip: string | null): HeadFacts | null {
  if (!batchesFacts(ref) || !state.pr?.ph) return null
  const { n, ph, base } = state.p
  const known = lookup(state, ref)
  const fits = (facts: HeadFacts | null | undefined): facts is HeadFacts => !!facts && facts.head === ph && (tip === null || (facts.base === base && facts.baseSha === tip))
  const own = known(n)
  if (fits(own)) return own
  // 방금 읽었는데도 맞지 않은 것이면 HEAD 나 기준 브랜치가 막 바뀐 것이다. 같은 것을 다시 묻지 않는다
  const asked = `${ph} ${tip ?? ""}`
  if (state.headFactsMissed.get(n) === asked) return null
  const others = state.o.items
    .map((item) => item.split(":")[0])
    .filter((m) => {
      const facts = known(m)
      return m !== n && !state.merged.some(([done]) => done === m) && (!facts || (tip !== null && facts.base === base && facts.baseSha !== tip))
    })
  const got = fetchFacts(state, ref, [...new Set([n, ...others])].slice(0, FACTS_BATCH).map(Number))
  const found = got?.get(Number(n))?.facts
  if (fits(found)) return found
  if (got) state.headFactsMissed.set(n, asked)
  return null
}

// 기준 브랜치의 지금 커밋에서 읽은 값
function atTip(state: StepState, ref: RepoRef | null): HeadFacts | null {
  if (!batchesFacts(ref) || !state.pr?.base) return null
  const tip = baseTip(state, state.p.base)
  return tip === null ? null : current(state, ref, tip)
}

// 지금 PR 의 최근 커밋(옛 것부터, 마지막이 HEAD)
export function knownCommits(state: StepState, ref: RepoRef | null): string[] | null {
  return atTip(state, ref)?.commits ?? null
}

// 지금 PR 의 HEAD 에서 돈 Actions 실행의 종류. 실행은 나중에 더 생길 수 있어 없는 번호는 부르는 쪽이 REST 로 찾는다
export function knownRuns(state: StepState, ref: RepoRef | null): Record<string, HeadRunFact> | null {
  return current(state, ref, null)?.runs ?? null
}

// REST 로 찾은 실행의 종류를 더한다
export function rememberRuns(state: StepState, ref: RepoRef | null, head: string, runs: Record<string, HeadRunFact>): void {
  if (!batchesFacts(ref) || !state.pr) return
  const facts = lookup(state, ref)(state.p.n)
  if (facts?.head === head && Object.keys(runs).some((id) => !facts.runs[id])) remember(state, ref, [[state.p.n, { ...facts, runs: { ...facts.runs, ...runs } }]])
}

// 지금 PR 이 바꾼 파일. 이름을 바꾼 파일이 있거나 100개를 넘으면 readAll 이 REST 로 읽은 전체 목록을 쓰고, 그것이 같은 HEAD 와 기준 커밋의 것이면 함께 기억한다. 아니면 방금 읽은 목록으로 돌려주기만 한다
export function knownFiles(state: StepState, ref: RepoRef | null, readAll: () => unknown[] | null): HeadFile[] | null {
  const facts = atTip(state, ref)
  if (!batchesFacts(ref) || !facts) return null
  if (facts.files) return facts.files
  const all = restFilesAt(readAll(), facts.head)
  if (all?.sameHead && unmoved(state, ref, facts)) remember(state, ref, [[state.p.n, { ...facts, files: all.files }]])
  return all?.files ?? null
}

// REST 로 읽은 뒤에도 HEAD 와 기준 브랜치, 그 커밋이 그대로인지. 읽는 사이 PR 의 기준 브랜치를 바꿔도 파일 주소의 HEAD 는 같아 목록만으로는 모른다
function unmoved(state: StepState, ref: RepoRef, before: HeadFacts): boolean {
  const { n } = state.p
  const after = fetchFacts(state, ref, [Number(n)])?.get(Number(n))?.facts
  return after?.head === before.head && after.base === before.base && after.baseSha === before.baseSha
}

// REST 의 파일 목록에는 HEAD 가 따로 없고 파일 주소의 ref 에만 있다. 지운 파일의 주소는 HEAD 를 가리키지 않아, 지운 파일뿐이면 어느 HEAD 의 것인지 모른다
function restFilesAt(rows: unknown[] | null, head: string): { files: HeadFile[]; sameHead: boolean } | null {
  if (!rows) return null
  const files: HeadFile[] = []
  let seen = false
  let other = false
  for (const row of rows as (Record<string, unknown> | null)[]) {
    if (typeof row?.filename !== "string" || typeof row.status !== "string") return null
    if (row.status !== "removed") {
      if (/[?&]ref=([0-9a-f]+)$/.exec(String(row.contents_url))?.[1] === head) seen = true
      else other = true
    }
    files.push({ filename: row.filename, status: row.status, ...(typeof row.previous_filename === "string" ? { previous_filename: row.previous_filename } : {}) })
  }
  return { files, sameHead: seen && !other }
}
