import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { reviewOnlyLabel } from "../../core/review-only.ts"
import { apiTarget } from "../github/gh.ts"
import { candidateHold, guardedGroup, guarded, protectedRuntime, preflight, inWriteScope, type Write, type WriteRuntime } from "./guarded-write.ts"
import { requireKnown } from "../queue/protection.ts"
import { github, withGitHub, type GitHub, type Got } from "../github/port.ts"

// 큐의 시도 기록도 보호 판정이 끝난 뒤에만 남긴다.
const before = new AsyncLocalStorage<() => void>()

export function onSend<T>(prepare: () => void, work: () => T) {
  if (!protectedRuntime()) {
    prepare()
    return work()
  }
  let prepared = false
  return before.run(() => {
    if (!prepared) prepare()
    prepared = true
  }, work)
}

export const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

function send<T>(req: Write, call: () => Got<T>) {
  return guarded(
    req,
    () => {
      before.getStore()?.()
      return call()
    },
    (r) => (!r.ok ? "unknown" : req.kind === "merge" || req.kind === "update" || req.kind === "rerun" || req.kind === "cancel" ? "accepted" : "completed"),
  )
}

// 격리 밖 실행기가 명령 전체를 이 범위에서 실행한다. 읽기는 주입받은 포트를 그대로 사용한다.
export function withProtectedWrites<T>(runtime: WriteRuntime, work: () => T) {
  const port = github()
  const { pulls: p, repos: r, checks: c } = port
  const guardedPort: GitHub = {
    ...port,
    pulls: {
      ...p,
      edit: (repo, number, text, o) => send({ kind: "body", repo, number, detail: fingerprint(text) }, () => p.edit(repo, number, text, o)),
      editBase: (n, base) => send({ kind: "retarget", number: Number(n), detail: base }, () => p.editBase(n, base)),
      setDraft: (repo, n, draft, o) => send({ kind: draft ? "draft" : "ready", repo, number: Number(n) }, () => p.setDraft(repo, n, draft, o)),
      comment: (repo, n, body, o) => send({ kind: "comment", repo, number: Number(n), detail: fingerprint(body) }, () => p.comment(repo, n, body, o)),
      close: (repo, number, o) => send({ kind: "close", repo, number }, () => p.close(repo, number, o)),
      updateBranch: (ref, number, oid) => {
        requireKnown(ref.host && oid, "갱신할 호스트와 커밋이 필요하다")
        return send({ kind: "update", repo: { host: ref.host, slug: ref.slug }, number, oid }, () => p.updateBranch(ref, number, oid))
      },
      merge: (n, how) => send({ kind: "merge", number: Number(n), oid: how.matchHead, method: how.method }, () => p.merge(n, how)),
      create: (repo, pr, o) => {
        requireKnown(!pr.labels?.some(reviewOnlyLabel), "점검 전용 라벨은 직접 설정한다")
        return send({ kind: "create", repo, branch: pr.head, detail: fingerprint(pr) }, () => p.create(repo, pr, o))
      },
    },
    repos: {
      ...r,
      createBranch: (repo, branch, oid, o) => send({ kind: "branch", repo, branch, oid }, () => r.createBranch(repo, branch, oid, o)),
      deleteBatchBranch: (repo, branch, o) => send({ kind: "delete", repo, branch }, () => r.deleteBatchBranch(repo, branch, o)),
    },
    checks: {
      ...c,
      cancelRun: (repo, id, o) => send({ kind: "cancel", repo, run: String(id) }, () => c.cancelRun(repo, id, o)),
      rerunFailed: (repo, id, o) => send({ kind: "rerun", repo, run: String(id) }, () => c.rerunFailed(repo, id, o)),
    },
  }
  return inWriteScope(runtime, () => withGitHub(guardedPort, work))
}

// 별도 프로세스는 현재 호출 범위를 물려받지 않는다. 보호 경로에서는 수신 측도 검사하는 실행기만 쓴다.
export function launchProtectedQueue(prs: readonly { number: number; head: string; url?: string }[], args: string[], fd: number) {
  const runtime = protectedRuntime()
  if (!runtime) {
    for (const pr of prs) {
      const repo = apiTarget(pr.url ?? "")
      const error = repo ? candidateHold(pr.number, pr.head, repo) : "자동 큐의 대상 저장소를 확인하지 못했다"
      if (error) return { ok: false as const, error }
    }
    return null
  }
  const launch = runtime.launch
  if (!launch) return { ok: false as const, error: "격리된 머지 큐 실행기를 확인하지 못했다" }
  const detail = fingerprint(args)
  for (const pr of prs) preflight({ kind: "launch", number: pr.number, oid: pr.head, detail })
  return guardedGroup(
    prs.map((pr) => ({ kind: "launch", number: pr.number, oid: pr.head, detail })),
    () => launch(args, fd),
    (r) => (r.ok ? "accepted" : "failed"),
  )
}
