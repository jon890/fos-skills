import { localPreflight } from "../pr/guarded-write.ts"
import { randomUUID } from "node:crypto"
import { batchOf } from "../../core/queue-settings.ts"
import { loadConfig } from "../config.ts"
import { apiTarget } from "../github/gh.ts"
import { failureText, github, type RepoRef } from "../github/port.ts"
import { git } from "../git.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { saveText, savedText } from "../fs.ts"
import { leaveBatches } from "../queue/batch-guard.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { FIX_KEY, parseFixDrafts, SHA, type FixDrafts } from "./fix-drafts.schema.ts"

function repositoryKey(ref: RepoRef, pr: string | number): string {
  return `${ref.host}/${ref.slug}#${pr}`.toLowerCase()
}

const draftFile = (repo: string): StateFile => stateFile(repo, "fix-drafts.json")

function readDrafts(file: StateFile): FixDrafts {
  const records = parseFixDrafts(JSON.parse(savedText(file) ?? "{}"))
  if (!records) throw new Error(`수정 요청 Draft 기록을 읽지 못했다: ${file}`)
  return records
}

function writeDrafts(file: StateFile, records: FixDrafts): void {
  saveText(file, `${JSON.stringify(records, null, 2)}\n`)
}

function openPr(repo: string, pr: string) {
  const got = github().pulls.viewJson(pr, "headRefName,headRefOid,state,url,isDraft", { cwd: repo, cache: false, repoFromCwd: true })
  if (!got.ok) throw new Error(failureText(got.failure))
  const { headRefName, headRefOid, state, url, isDraft } = got.value
  const target = typeof url === "string" ? apiTarget(url) : null
  if (state !== "OPEN" || typeof headRefName !== "string" || !headRefName || typeof headRefOid !== "string" || !SHA.test(headRefOid) || !target || typeof isDraft !== "boolean") {
    throw new Error(`열린 PR #${pr} 의 저장소, 브랜치, head 와 Draft 상태를 확인하지 못했다`)
  }
  return { branch: headRefName, head: headRefOid.toLowerCase(), target, url: url as string, key: repositoryKey(target, pr), draft: isDraft }
}

function setDraft(repo: string, target: RepoRef, pr: string, draft: boolean): void {
  localPreflight({ cwd: repo, repo: target, number: Number(pr), kind: draft ? "draft" : "ready" })
  const changed = github().pulls.setDraft(target, pr, draft, { cwd: repo })
  if (!changed.ok) throw new Error(failureText(changed.failure))
}

// 원래 Draft 인 PR 에도 기록을 남길 저장소인가. 묶기를 켜지 않고 묶음 기록도 없으면 Draft 는 수정 요청 기록 없이 둔다.
// 설정을 읽지 못하면 묶기를 켰는지 모르므로 남긴다. 남은 기록은 준비 보고가 지우고, 없으면 고치는 중에 다시 묶인다
function batching(repo: string, batches: number): boolean {
  if (batches > 0) return true
  try {
    return batchOf(loadConfig(repo)) !== null
  } catch {
    return true
  }
}

// 묶음에서 먼저 빼고 Draft 로 바꾼 뒤 적는다. 묶음이 머지 요청 단계거나 묶음 기록을 읽지 못하면 아무것도 바꾸지 않고 던진다.
// 잠금 순서: 이 기록을 먼저 잠그고 묶음 기록을 잠근다. 묶음 기록을 잠근 채 이 잠금을 잡지 않는다
export function holdForFix(repo: string, pr: string, dispatch: string, takeOver: boolean): boolean {
  const file = draftFile(repo)
  return withOwnerLock(file.beside(".lock"), () => {
    const remote = openPr(repo, pr)
    const local = git(repo, ["branch", "--show-current"])
    if (local.code !== 0 || local.stdout.trim() !== remote.branch) {
      throw new Error(`PR #${pr} 의 브랜치가 worker 워크트리의 브랜치와 다르다`)
    }
    const records = readDrafts(file)
    const previous = records[remote.key]
    if (takeOver && !previous) throw new Error(`PR #${pr} 에 인계할 수정 요청이 없다`)
    if (previous && previous.dispatch !== dispatch && !takeOver) {
      throw new Error(`PR #${pr} 에 다른 worker 가 맡은 수정 요청이 있다. 담당을 바꾸려면 --take-over 를 쓴다`)
    }
    localPreflight({ cwd: repo, repo: remote.target, number: Number(pr), oid: remote.head, kind: "draft" })
    const batches = leaveBatches(repo, { url: remote.url, number: Number(pr) }, "수정 요청을 받았다. 고친 뒤 다시 묶는다")
    if (!previous && remote.draft && !batching(repo, batches)) return false
    // 다시 요청하거나 담당을 넘길 때도 처음 요청의 표시를 그대로 둔다. 그 사이 누가 Ready 로 바꿨으면 여기서 Draft 로 바꾼 PR 이다
    const wasDraft = remote.draft && (!previous || previous.wasDraft === true)

    if (!remote.draft) setDraft(repo, remote.target, pr, true)
    records[remote.key] = { dispatch, head: remote.head, nonce: randomUUID(), at: new Date().toISOString(), ...(wasDraft ? { wasDraft } : {}) }
    try {
      writeDrafts(file, records)
    } catch (error) {
      if (!remote.draft) {
        try {
          setDraft(repo, remote.target, pr, false)
        } catch (rollback) {
          throw new Error(`PR #${pr} 이 Draft 로 남았다. 기록 저장 실패: ${(error as Error).message}. Ready 복구 실패: ${(rollback as Error).message}`)
        }
      }
      throw error
    }
    return !remote.draft
  })
}

// 메일 전에 읽은 nonce 는 새 요청이 들어오면 낡은 값이 된다. 전환과 삭제는 발신이 확인된 뒤 같은 잠금 안에서 한다.
export function prepareFixDraftRelease(repo: string, pr: string, dispatch: string, head: string): (() => string | undefined) | undefined {
  const file = draftFile(repo)
  const records = readDrafts(file)
  if (!Object.entries(records).some(([key, row]) => key.endsWith(`#${pr}`) && row.dispatch === dispatch)) return
  const { key } = openPr(repo, pr)
  const pending = records[key]
  if (pending?.dispatch !== dispatch) return

  return () =>
    withOwnerLock(file.beside(".lock"), () => {
      const current = readDrafts(file)
      const record = current[key]
      if (record?.dispatch !== dispatch || record.nonce !== pending.nonce) return
      const remote = openPr(repo, pr)
      if (remote.key !== key || remote.head !== head) {
        throw new Error(`PR #${pr} 의 저장소나 원격 head 가 준비 보고와 다르다. push 뒤 다시 보고한다`)
      }
      // 원래 Draft 였던 PR 은 커밋을 더하지 않고 끝났어도 요청이 끝난 것이다. 기록이 남으면 다시 묶지 못한다
      if (!record.wasDraft) {
        if (remote.head === record.head) return remote.draft ? `PR #${pr} 의 원격 head 가 바뀌지 않아 Draft 로 남았다` : undefined
        if (remote.draft) setDraft(repo, remote.target, pr, false)
      }
      delete current[key]
      writeDrafts(file, current)
    })
}

// 열린 목록의 누락(조회 한도나 필터)을 닫힘으로 보지 않는다. GitHub 가 확인해 준 기록만 nonce 를 대조해 지운다.
export function pruneFixDrafts(repo: string, openPrs: readonly { url: string; number: number }[]): void {
  const file = draftFile(repo)
  const records = readDrafts(file)
  const open = new Set(
    openPrs.map(({ url, number }) => {
      const target = apiTarget(url)
      return target ? repositoryKey(target, number) : null
    }),
  )
  const candidates = new Map<string, number[]>()
  for (const key of Object.keys(records)) {
    if (open.has(key)) continue
    const match = FIX_KEY.exec(key)
    if (!match) continue
    const [, host, slug, pr] = match
    const repository = `${host}/${slug}`
    const prs = candidates.get(repository) ?? []
    prs.push(Number(pr))
    candidates.set(repository, prs)
  }
  const closed: string[] = []
  for (const [repository, prs] of candidates) {
    const split = repository.indexOf("/")
    const ref = { host: repository.slice(0, split), slug: repository.slice(split + 1) }
    const got = github().pulls.byNumbers(ref, prs, false, { cwd: repo })
    if (!got.ok) throw new Error(failureText(got.failure))
    for (const [pr, facts] of got.value) {
      if (facts.state === "CLOSED" || facts.state === "MERGED") closed.push(repositoryKey(ref, pr))
    }
  }
  if (closed.length === 0) return
  withOwnerLock(file.beside(".lock"), () => {
    const current = readDrafts(file)
    const expired = closed.filter((key) => current[key]?.nonce === records[key]?.nonce)
    if (expired.length === 0) return
    for (const key of expired) delete current[key]
    writeDrafts(file, current)
  })
}
