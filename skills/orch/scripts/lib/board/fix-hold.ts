import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { linesRev, normalizeLines, type Line } from '../../../../../modules/work-board/item.ts'
import { FIX_HOLD } from '../../core/auto-merge.ts'
import { detailLines, type BoardItem } from '../../core/board-details.ts'
import { isObject } from '../../core/json.ts'
import { readBoard } from './board.ts'
import { boardPath, writeBoard } from './board-file.ts'
import { sameLinesPlan } from './board-ops.ts'
import { apiTarget } from '../github/gh.ts'
import { failureText, github, type RepoRef } from '../github/port.ts'
import { git, mainCheckout } from '../git.ts'
import { withOwnerLock } from '../owner-lock.ts'
import { makeParent, pathOf } from '../paths.ts'

const SHA = /^[a-f0-9]{40}$/i

const FIX_KEY = /^([^/#]+)\/([^/#]+\/[^/#]+)#([1-9][0-9]*)$/

type FixDraft = { dispatch: string; head: string; nonce: string; at: string }
type FixDrafts = Record<string, FixDraft>

function repositoryKey(ref: RepoRef, pr: string | number): string {
  return `${ref.host}/${ref.slug}#${pr}`.toLowerCase()
}

function draftFile(repo: string): string {
  return join(pathOf('state', repo), 'fix-drafts.json')
}

function readDrafts(file: string): FixDrafts {
  let data: unknown
  try {
    data = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  if (
    !isObject(data) ||
    Object.entries(data).some(
      ([key, row]) =>
        !FIX_KEY.test(key) || !isObject(row) || typeof row.dispatch !== 'string' || typeof row.head !== 'string' || !SHA.test(row.head) || typeof row.nonce !== 'string' || typeof row.at !== 'string',
    )
  )
    throw new Error(`수정 요청 Draft 기록을 읽지 못했다: ${file}`)
  return data as FixDrafts
}

function writeDrafts(file: string, records: FixDrafts): void {
  const temp = `${file}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(records, null, 2)}\n`)
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}

function openPr(repo: string, pr: string) {
  const got = github().pulls.viewJson(pr, 'headRefName,headRefOid,state,url,isDraft', { cwd: repo, cache: false, repoFromCwd: true })
  if (!got.ok) throw new Error(failureText(got.failure))
  const { headRefName, headRefOid, state, url, isDraft } = got.value
  const target = typeof url === 'string' ? apiTarget(url) : null
  if (state !== 'OPEN' || typeof headRefName !== 'string' || !headRefName || typeof headRefOid !== 'string' || !SHA.test(headRefOid) || !target || typeof isDraft !== 'boolean') {
    throw new Error(`열린 PR #${pr} 의 저장소, 브랜치, head 와 Draft 상태를 확인하지 못했다`)
  }
  return { branch: headRefName, head: headRefOid.toLowerCase(), target, key: repositoryKey(target, pr), draft: isDraft }
}

function setDraft(repo: string, target: RepoRef, pr: string, draft: boolean): void {
  const changed = github().pulls.setDraft(target, pr, draft, { cwd: repo })
  if (!changed.ok) throw new Error(failureText(changed.failure))
}

export function holdForFix(repo: string, pr: string, dispatch: string, takeOver: boolean): boolean {
  const file = draftFile(repo)
  makeParent(file, repo)
  return withOwnerLock(`${file}.lock`, () => {
    const remote = openPr(repo, pr)
    const local = git(repo, ['branch', '--show-current'])
    if (local.code !== 0 || local.stdout.trim() !== remote.branch) {
      throw new Error(`PR #${pr} 의 브랜치가 worker 워크트리의 브랜치와 다르다`)
    }
    const records = readDrafts(file)
    const previous = records[remote.key]
    if (takeOver && !previous) throw new Error(`PR #${pr} 에 인계할 수정 요청이 없다`)
    if (previous && previous.dispatch !== dispatch && !takeOver) {
      throw new Error(`PR #${pr} 에 다른 worker 가 맡은 수정 요청이 있다. 담당을 바꾸려면 --take-over 를 쓴다`)
    }
    if (!previous && remote.draft) return false

    if (!remote.draft) setDraft(repo, remote.target, pr, true)
    records[remote.key] = { dispatch, head: remote.head, nonce: randomUUID(), at: new Date().toISOString() }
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
    withOwnerLock(`${file}.lock`, () => {
      const current = readDrafts(file)
      const record = current[key]
      if (record?.dispatch !== dispatch || record.nonce !== pending.nonce) return
      const remote = openPr(repo, pr)
      if (remote.key !== key || remote.head !== head) {
        throw new Error(`PR #${pr} 의 저장소나 원격 head 가 준비 보고와 다르다. push 뒤 다시 보고한다`)
      }
      if (remote.head === record.head) return remote.draft ? `PR #${pr} 의 원격 head 가 바뀌지 않아 Draft 로 남았다` : undefined
      if (remote.draft) setDraft(repo, remote.target, pr, false)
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
    const split = repository.indexOf('/')
    const ref = { host: repository.slice(0, split), slug: repository.slice(split + 1) }
    const got = github().pulls.byNumbers(ref, prs, false, { cwd: repo })
    if (!got.ok) throw new Error(failureText(got.failure))
    for (const [pr, facts] of got.value) {
      if (facts.state === 'CLOSED' || facts.state === 'MERGED') closed.push(repositoryKey(ref, pr))
    }
  }
  if (closed.length === 0) return
  withOwnerLock(`${file}.lock`, () => {
    const current = readDrafts(file)
    const expired = closed.filter((key) => current[key]?.nonce === records[key]?.nonce)
    if (expired.length === 0) return
    for (const key of expired) delete current[key]
    writeDrafts(file, current)
  })
}

function details(item: BoardItem): Line[] {
  return normalizeLines(item.details ?? []).filter((line) => line.text.trim())
}

// 보드의 다른 줄과 동시에 고칠 때는 새 줄 목록을 읽고 다시 판정한다.
function edit(file: string, change: (items: BoardItem[]) => { item: BoardItem; lines: Line[] } | null): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    const next = change(readBoard(file))
    if (!next) return
    const done = writeBoard(file, sameLinesPlan(next.item.id, linesRev(next.item), [{ kind: 'set', id: next.item.id, exact: true, detail: detailLines(next.lines) }]))
    if (done.result.ok) return
    if (attempt === 0 && done.result.refusal.kind === 'retry-later') continue
    throw new Error(done.stderr.trim() || `보드 명령 종료 코드 ${done.code}`)
  }
}

// 메일 전의 보류를 기억하고, 메일이 전달된 뒤에도 같은 요청이 열려 있을 때만 끝낸다.
export function prepareLegacyFixRelease(repo: string, pr: string, dispatch: string, head: string): (() => void) | undefined {
  const file = boardPath(mainCheckout(repo))
  let items: BoardItem[]
  try {
    items = readBoard(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const item of items) {
    const pending = details(item).find((line) => {
      const match = !line.done && FIX_HOLD.exec(line.text)?.groups
      return match && match.pr === pr && match.head !== head && match.dispatch === dispatch
    })
    if (!pending) continue
    return () => {
      const remote = openPr(repo, pr)
      if (remote.head !== head || remote.key !== `${FIX_HOLD.exec(pending.text)?.groups?.repository}#${pr}`) {
        throw new Error(`PR #${pr} 의 저장소나 원격 head 가 준비 보고와 다르다. push 뒤 다시 보고한다`)
      }
      edit(file, (current) => {
        const row = current.find((row) => row.id === item.id)
        if (!row) return null
        const lines = details(row)
        const target = lines.find((line) => !line.done && line.text === pending.text)
        if (!target) return null
        target.done = true
        return { item: row, lines }
      })
    }
  }
}
