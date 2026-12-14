import { randomBytes } from 'node:crypto'
import { basename } from 'node:path'
import { linesRev, normalizeLines, type Line } from '../../../../../modules/work-board/item.ts'
import { FIX_HOLD } from '../../core/auto-merge.ts'
import { detailLines, type BoardItem } from '../../core/board-details.ts'
import { boardWorkerRows } from '../../core/board-workers.ts'
import { matchBoardItems } from '../../core/merge-readiness.ts'
import { readBoard } from './board.ts'
import { boardPath, writeBoard } from './board-file.ts'
import { sameLinesPlan } from './board-ops.ts'
import { apiTarget } from '../github/gh.ts'
import { failureText, github } from '../github/port.ts'
import { git, mainCheckout } from '../git.ts'

const SHA = /^[a-f0-9]{40}$/i

function openPr(repo: string, pr: string): { branch: string; head: string; repository: string } {
  const got = github().pulls.viewJson(pr, 'headRefName,headRefOid,state,url', { cwd: repo, cache: false, repoFromCwd: true })
  if (!got.ok) throw new Error(failureText(got.failure))
  const { headRefName, headRefOid, state, url } = got.value as { headRefName?: unknown; headRefOid?: unknown; state?: unknown; url?: unknown }
  const target = typeof url === 'string' ? apiTarget(url) : null
  if (state !== 'OPEN' || typeof headRefName !== 'string' || !headRefName || typeof headRefOid !== 'string' || !SHA.test(headRefOid) || !target) {
    throw new Error(`열린 PR #${pr} 의 저장소, 브랜치와 head 를 확인하지 못했다`)
  }
  return { branch: headRefName, head: headRefOid.toLowerCase(), repository: `${target.host}/${target.slug}`.toLowerCase() }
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

export function holdForFix(repo: string, pr: string, dispatch: string): void {
  const { branch, head, repository } = openPr(repo, pr)
  const local = git(repo, ['branch', '--show-current'])
  if (local.code !== 0 || local.stdout.trim() !== branch) {
    throw new Error(`PR #${pr} 의 브랜치가 worker 워크트리의 브랜치와 다르다`)
  }
  const root = mainCheckout(repo)
  const file = boardPath(root)
  const text = `머지 보류: 수정 요청 #${pr} ${head} ${dispatch} ${repository} ${randomBytes(4).toString('hex')}`
  edit(file, (items) => {
    const own = items.filter((item) => !item['feature-repo'] || item['feature-repo'] === root)
    const worktree = basename(repo)
    const attached = own.filter((item) => boardWorkerRows(item).some((row) => row.dispatch === dispatch))
    const candidates = attached.length ? attached : own.filter((item) => item.branch === branch || item.worktree === worktree)
    const match = matchBoardItems(candidates, pr, branch, worktree)
    const item = match?.ids.length === 1 ? candidates.find((item) => item.id === match.ids[0]) : undefined
    if (!item || item.status === 'done') throw new Error(`PR #${pr} 의 진행 중인 보드 항목을 하나로 정할 수 없다`)
    const kept = details(item).filter((line) => {
      const match = !line.done && FIX_HOLD.exec(line.text)?.groups
      if (!match || match.pr !== pr || match.repository !== repository) return true
      if (match.dispatch !== dispatch) throw new Error(`PR #${pr} 에 다른 worker 가 맡은 수정 요청이 있다`)
      return false
    })
    return { item, lines: [...kept, { text, done: false }] }
  })
}

// 메일 전의 보류를 기억하고, 메일이 전달된 뒤에도 같은 요청이 열려 있을 때만 끝낸다.
export function prepareFixRelease(repo: string, pr: string, dispatch: string, head: string): (() => void) | undefined {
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
      if (remote.head !== head || remote.repository !== FIX_HOLD.exec(pending.text)?.groups?.repository) {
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
