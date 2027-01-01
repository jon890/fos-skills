import { github } from "../github/port.ts"
import { isObject } from "../../core/json.ts"
import { AsyncLocalStorage } from "node:async_hooks"
import { isDeepStrictEqual } from "node:util"
import { BATCH_BRANCH_PREFIX } from "../../core/batch.ts"
import { sameBranch, sameRepo, type Repository } from "../../core/review-only.ts"
import { readBatches } from "../queue/batch-store.ts"
import { type WriteProof, recheck, checkGroup, checkMerge, requireKnown, WriteHeld } from "../queue/protection.ts"
import { git } from "../git.ts"
import { branchTarget, lookupPr } from "./review-only.ts"
import { lockedJournal, owns, type Owner } from "./write-record.ts"
import { validOid, type Attempt, type Journal, type Outcome } from "./write-record.schema.ts"

type Operation = "launch" | "body" | "draft" | "ready" | "comment" | "review" | "update" | "merge" | "retarget" | "create" | "close" | "rerun" | "cancel" | "delete" | "push" | "branch"
export type Write = { cwd?: string; base?: string; kind: Operation; repo?: Repository; number?: number; oid?: string; branch?: string; method?: string; run?: string; detail?: string }
type Binding = { owner: Owner; id: string; assignment: string; oid: string; number?: number; base?: string; isolated: true; permitted: true; paused: false }
// 실행기만 대상과 불변 요청 번호를 정한다. CI 실행 번호도 실제 PR과 커밋에 연결해야 한다.
export type WriteRuntime = {
  cwd: string
  repo: Repository
  bind: (request: Readonly<Write>) => Binding | null
  report: (line: string) => void
  beforeMerge?: (input: object) => Promise<import("../coordinator/events.ts").FireResult>
  review?: (args: string[]) => [number, string, string]
  launch?: (args: readonly string[], fd: number) => import("../proc.ts").Detached
  observe: (attempt: Readonly<Attempt>) => Outcome
}
const scope = new AsyncLocalStorage<WriteRuntime>()
export const protectedRuntime = () => scope.getStore()
export const inWriteScope = <T>(runtime: WriteRuntime, work: () => T) => scope.run(runtime, work)

export function candidateHold(number: number, oid: string, repo?: Repository) {
  const runtime = protectedRuntime()
  if (!runtime) {
    try {
      localCheck({ kind: "launch", repo, number, oid })
      return null
    } catch (error) {
      return String(error)
    }
  }
  if (repo && !sameRepo(repo, runtime.repo)) return "저장소가 다르다"
  const p = lookupPr(runtime.cwd, { ...runtime.repo, number }, undefined, { oid, openOnly: true })
  return p.status === "꺼짐" ? null : `${p.url ?? ""} 보호 ${p.status} · ${p.reason}`
}

function inspect(runtime: WriteRuntime, req: Write) {
  const b = runtime.bind(structuredClone(req))
  requireKnown(b && b.isolated === true && b.permitted === true && b.paused === false && validOid(b.oid) && b.id.trim() && b.assignment.trim(), "격리, 배정 또는 권한을 확인하지 못했다")
  requireKnown((!req.repo || sameRepo(req.repo, runtime.repo)) && (req.number === undefined || req.number === b.number) && (req.oid === undefined || req.oid === b.oid))
  if (req.branch !== undefined) requireKnown(sameBranch(b.owner.head, { ...runtime.repo, ref: "refs/heads/" + req.branch }))
  return b
}

function localCheck(...requests: Write[]) {
  try {
    return recheck((proof) => {
      for (const req of requests) checkTarget(req, proof)
    })
  } catch (error) {
    if (error instanceof WriteHeld) throw error
    throw new WriteHeld("변경 대상이나 쓰기 권한을 확인하지 못했다")
  }
}

function checkTarget(req: Write, proof: WriteProof) {
  const decision = github().writeDecision?.(req)
  if (decision) return proof.allow(decision)
  const { repo, branch, base, cwd = process.cwd() } = req
  let { number, oid } = req
  requireKnown(repo, "저장소를 확인하지 못했다")
  const received = github().repos.rest(repo.host, `repos/${repo.slug}`, { cwd, cache: false }, false)
  const access = received.ok && isObject(received.value) ? received.value : undefined
  if (typeof access?.full_name !== "string" || access.full_name.toLowerCase() !== repo.slug.toLowerCase() || !isObject(access.permissions) || access.permissions.push !== true)
    proof.allow({ status: "확인 불가", reason: "저장소 쓰기 권한을 확인하지 못했다" })
  proof.facts.push([access?.node_id, access?.permissions])
  if (req.run) {
    const response = github().checks.run(repo, Number(req.run), { cwd, cache: false })
    requireKnown(response.ok && isObject(response.value) && String(response.value.id) === req.run && validOid(response.value.head_sha), "CI 실행과 커밋을 확인하지 못했다")
    const pulls = response.value.pull_requests
    requireKnown(
      Array.isArray(pulls) && pulls.length === 1 && isObject(pulls[0]) && typeof pulls[0].number === "number" && isObject(pulls[0].head) && pulls[0].head.sha === response.value.head_sha,
      "CI 실행의 PR을 확인하지 못했다",
    )
    if (number === undefined && req.kind === "rerun") {
      number = pulls[0].number
      oid = response.value.head_sha
    }
    requireKnown(number === pulls[0].number, "CI 실행의 PR이 다르다")
    requireKnown(response.value.head_sha === oid, "CI 실행의 커밋이 바뀌었다")
  }
  if (branch) {
    if (req.kind === "push" || req.kind === "delete") {
      const url = git(cwd, ["remote", "get-url", "--push", "--all", "origin"])
      const ref = "refs/heads/" + branch
      requireKnown(url.code === 0 && !url.stdout.trim().includes("\n") && branchTarget(cwd, url.stdout.trim(), ref, [{ head: { ...repo, ref } }]), "푸시 대상 저장소를 확인하지 못했다")
    }
    check(proof, { repo, cwd }, req, { oid, number, base, owner: { head: { ...repo, ref: "refs/heads/" + branch } } })
  } else {
    requireKnown(number && !["merge", "update", "push", "create", "delete", "branch"].includes(req.kind))
    const url = proof.pr(cwd, repo, number, undefined, oid)
    const head = proof.head(url)
    if (req.kind === "rerun" && head?.ref.startsWith("refs/heads/" + BATCH_BRANCH_PREFIX)) check(proof, { repo, cwd }, req, { number, oid, owner: { head } })
  }
  if (access?.node_id !== proof.scope(repo)?.id) proof.allow({ status: "확인 불가", reason: "저장소 권한과 PR의 저장소 ID를 다시 확인한다" })
}

function check(proof: WriteProof, runtime: Pick<WriteRuntime, "repo" | "cwd">, req: Write, b: { oid?: string; number?: number; base?: string; owner: Pick<Owner, "head"> }) {
  const { cwd, repo } = runtime
  const { oid, number, owner } = b
  const head = owner.head
  const branch = head.ref.slice(11)
  const cleanup = ["cancel", "close", "delete"].includes(req.kind)
  let baseOid: string | undefined
  if (req.kind === "merge") {
    requireKnown(oid && number && b.base && req.method && ["merge", "squash", "rebase"].includes(req.method))
    baseOid = checkMerge(cwd, repo, number, oid, req.method, b.base, proof)
  }
  if (branch.startsWith(BATCH_BRANCH_PREFIX)) {
    requireKnown(sameRepo(head, repo))
    const { batches, errors } = readBatches(cwd)
    const matches = batches
      .filter((batch) => batch.repository === `${repo.host}/${repo.slug}`.toLowerCase())
      .flatMap((batch) => [...batch.past, batch.current].flatMap((p) => (p?.branch === branch ? [{ batch, p }] : [])))
    requireKnown(!errors.length && matches.length === 1, "묶음 기록을 확인하지 못했다")
    const { batch, p } = matches[0]
    requireKnown(p.head === (oid ?? p.head) && (p.pr === null || p.pr === number))
    requireKnown(batch.phase !== "merging" || batch.current !== p, "묶음 머지 접수 확인 중이다")
    if (!cleanup) {
      requireKnown(batch.current === p && batch.phase === "checking")
      checkGroup(cwd, repo, batch, p, proof)
    }
  }
  if (["update", "push", "branch", "create", "delete"].includes(req.kind) || number === undefined) {
    const result = proof.branch(cwd, { head, base: repo, number })
    if (req.kind === "create") requireKnown(result?.status !== "꺼짐", "이미 열린 PR이 있다")
  }
  if (number === undefined) {
    requireKnown(["push", "branch", "create", "delete", "cancel"].includes(req.kind))
    return null
  }
  return proof.pr(cwd, repo, number, head, oid, !cleanup, b.base, baseOid)
}

function snapshot(b: Binding) {
  const { owner, ...rest } = b
  return structuredClone({ ...rest, head: owner.head, owner: owner.owner, instance: owner.instance, place: owner.place })
}

function observeLast(runtime: WriteRuntime, owner: Owner, journal: Journal, save: (j: Journal) => void) {
  const last = journal.history.at(-1)
  if (last && (last.outcome === "unknown" || last.outcome === "accepted")) {
    if (last.action === "queue") {
      const next = runtime.observe(Object.freeze({ ...last }))
      if (next !== "unknown") {
        last.outcome = next
        save(journal)
      }
    }
    runtime.report(`${last.url ?? owner.head.ref} #${last.attempt} ${last.outcome}`)
  }

  return last
}

// 재개와 분할 전에도 결과를 대조한다. PR이 열려 있다는 사실만으로는 실패를 확정할 수 없다.
export function settled(req: Write) {
  const runtime = protectedRuntime()
  if (!runtime) return req.kind !== "merge"
  try {
    const { owner } = inspect(runtime, req)
    return lockedJournal(owner, (journal, save) => {
      requireKnown(owns(owner, journal))
      const last = observeLast(runtime, owner, journal, save)
      if (req.kind === "merge") return last?.action === "queue" && last.oid === req.oid && last.id.startsWith('["queue","merge",') && last.outcome === "failed"
      return !last || last.outcome === "completed" || last.outcome === "failed"
    })
  } catch {
    return false
  }
}

export function preflight(req: Write) {
  const runtime = protectedRuntime()
  if (runtime) {
    requireKnown(settled(req), "앞 요청의 결과를 확인하지 못했다")
    recheck((proof) => check(proof, runtime, req, inspect(runtime, req)))
  } else localCheck(req)
}

export function guarded<T>(request: Write, send: () => T, result: (value: T) => Outcome): T {
  return guardedGroup([request], send, result)
}

export function guardedGroup<T>(requests: Write[], send: () => T, result: (value: T) => Outcome): T {
  const runtime = protectedRuntime()
  if (!runtime) {
    localCheck(...requests)
    return send()
  }
  const pending: { journal: Journal; save: (j: Journal) => void; row: Attempt; verify: (proof: WriteProof) => void }[] = []
  // 모든 잠금과 판정을 얻기 전에는 어느 브랜치에도 발송 기록을 남기지 않는다.
  const submit = () => {
    recheck((proof) => {
      for (const item of pending) item.verify(proof)
    })
    const saved: typeof pending = []
    try {
      for (const item of pending) {
        item.journal.history.push(item.row)
        saved.push(item)
        item.save(item.journal)
      }
    } catch (error) {
      for (const { journal, save } of saved) {
        journal.history.pop()
        save(journal)
      }
      throw error
    }
    const value = send()
    const outcome = result(value)
    for (const { journal, save, row } of pending) {
      row.outcome = outcome
      save(journal)
    }
    requireKnown(outcome !== "unknown", "접수 확인 중이다")
    return value
  }
  const lock = (index: number): T => {
    if (index === requests.length) return submit()
    const req = structuredClone(requests[index])
    const b = inspect(runtime, req)
    const first = snapshot(b)
    const { owner } = b
    return lockedJournal(owner, (journal, save) => {
      requireKnown(owns(owner, journal), "현재 담당을 확인하지 못했다")
      const last = observeLast(runtime, owner, journal, save)
      requireKnown(!last || last.outcome === "completed" || last.outcome === "failed", "앞 요청의 접수나 결과를 확인 중이다")
      const id = JSON.stringify(["queue", req.kind, b.id])
      requireKnown(!journal.history.some((a) => a.id === id), "이미 보낸 요청이다")
      const verify = (proof: WriteProof) => {
        requireKnown(isDeepStrictEqual(first, snapshot(inspect(runtime, req))) && owns(owner, journal), "발송 직전 대상이나 권한이 바뀌었다")
        row.url = check(proof, runtime, req, b)
        requireKnown(isDeepStrictEqual(first, snapshot(inspect(runtime, req))) && owns(owner, journal), "조회 중 대상이나 권한이 바뀌었다")
      }
      const row: Attempt = {
        id,
        action: "queue",
        assignment: b.assignment,
        attempt: journal.history.length + 1,
        base: `https://${runtime.repo.host}/${runtime.repo.slug}`.toLowerCase(),
        url: null,
        oid: b.oid,
        outcome: "unknown",
      }
      pending.push({ journal, save, row, verify })
      return lock(index + 1)
    })
  }
  try {
    requireKnown(requests.length)
    return lock(0)
  } catch (error) {
    const held = error instanceof WriteHeld ? error : new WriteHeld("실행 조건이나 요청 결과를 확인하지 못했다")
    runtime.report("변경 보류 · " + held.message)
    throw held
  }
}

export function guardedGit<T extends { code: number }>(request: Write, send: () => T) {
  return guarded(request, send, (r) => (r.code === 0 ? "completed" : "unknown"))
}

export function localPreflight(req: Write) {
  if (!protectedRuntime()) localCheck(req)
}

export function queueWrite(cwd: string, p: { apiHost: string; owner: string; repo: string; branch: string; n: string; ph: string; base: string }) {
  return { cwd, repo: { host: p.apiHost, slug: p.owner + "/" + p.repo }, branch: p.branch, number: Number(p.n), oid: p.ph, base: p.base }
}
