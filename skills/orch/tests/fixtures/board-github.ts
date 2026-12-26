// 보드 동기화 테스트(board-sync-world.ts)의 GitHub 메모리 모델. 작업 폴더의 state.json 을 옛 가짜 gh(FAKE_GH)와 같은 뜻으로 읽어 포트 메서드로 답한다.
//   <PR 번호>        pr view 의 상태. 글이면 그 상태이고 draft 가 아니다. {state, isDraft} 객체면 그대로다
//   merge:<N>        머지 커밋({ mergeCommit: { oid } }, 글이면 그 oid). 없으면 조회 실패다
//   옛 가짜 gh 처럼 호출의 cwd 에 state.json 이 있으면 그 파일을 읽는다(저장소마다 PR 번호가 따로인 경우)
//   info:<N>         마지막 PR 판정의 title,headRefName 조회. 없으면 조회 실패다
//   files:<N>, evidence:<N>  파일 목록과 기능 완료 근거 조회(없으면 빈 객체). evidenceFails 면 근거 조회가 실패한다
//   issue:<N>        묶음 조회(refsByNumbers)가 읽는 이슈의 상태. PR 은 위의 <PR 번호> 를 읽는다. refsFails 면 그 조회가 실패한다
//   repoUrl          저장소 주소. 없으면 읽지 못해 묶음 조회를 하지 않는다
//   open             열린 PR 목록(--json number,title,headRefName). list 는 그 밖의 목록이고 --head 면 그 브랜치의 행만 준다. listFails 면 목록 조회가 실패한다.
//                    브랜치 묶음 조회(byHeads)도 list 의 행을 브랜치마다 앞에서 5개까지 준다. headsFails 면 그 조회가 실패한다
//   runs             배포 실행 목록(포트 밖 호출이라 withOutside 로 준다)
//   editOnce         첫 GitHub 호출 때 한 번 보드를 고친다(조회 중 사람이 고친 경우). edited.flag 로 한 번만 한다
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ghArgv } from '../../scripts/lib/github/gh-port.ts'
import { HEADS_PAGE } from '../../scripts/lib/github/pr-queries.ts'
import { MemoryGitHub } from './github-memory-model.ts'
import { withOutside } from '../../scripts/lib/github/outside.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts } from '../../scripts/lib/github/types.ts'

type Json = Record<string, any>

export class BoardGitHub extends MemoryGitHub {
  constructor(st: Json, dir: string) {
    super()
    if (st.repoUrl) this.state.repo.url = st.repoUrl
    const edit = st.editOnce as { board: string; id: string; fields?: Json; firstLine?: string } | undefined
    const flag = join(dir, 'edited.flag')
    this.onEveryCall(() => {
      if (!edit || existsSync(flag)) return
      writeFileSync(flag, '')
      const board = JSON.parse(readFileSync(edit.board, 'utf8')) as { items: Json[] }
      const item = board.items.find((one) => one.id === edit.id)!
      Object.assign(item, edit.fields ?? {})
      if (edit.firstLine) item.details[0] = typeof item.details[0] === 'string' ? edit.firstLine : { ...item.details[0], text: edit.firstLine }
      writeFileSync(edit.board, JSON.stringify(board))
    })
    const stateOf = (cwd: string | undefined): Json => {
      const file = cwd ? join(cwd, 'state.json') : ''
      return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Json : st
    }
    const viewOf = (n: string, fields: string, cwd: string | undefined): PrFacts | undefined => {
      const st = stateOf(cwd)
      if (fields === 'body,headRefOid,headRefName') return st.evidenceFails ? undefined : st[`evidence:${n}`] ?? {}
      if (fields === 'mergeCommit') {
        const merge = st[`merge:${n}`]
        return typeof merge === 'string' ? (merge ? { mergeCommit: { oid: merge } } : undefined) : merge
      }
      if (fields.startsWith('title,headRefName')) return st[`info:${n}`]
      if (fields === 'files') return st[`files:${n}`] ?? {}
      if (!(n in st)) return undefined
      const value = st[n]
      return typeof value === 'string' ? { state: value, isDraft: false } : value
    }
    this.pulls = {
      ...this.pulls,
      viewJson: (n, fields, read = {}) => this.answer('pulls.viewJson', [n, fields, read], ghArgv.viewJson(n, fields, read), 'github.com', () => {
        const facts = viewOf(String(n), fields, read.cwd)
        if (facts === undefined || read.shape !== '.mergeCommit.oid') return facts
        const oid = (facts.mergeCommit as { oid?: unknown } | null | undefined)?.oid
        return { mergeCommit: typeof oid === 'string' && oid ? { oid } : null }
      }),
      refsByNumbers: (ref, numbers, read) => this.answer('pulls.refsByNumbers', [ref, numbers, read], ghArgv.refsByNumbers(ref, numbers, read), ref.host, () => {
        const st = stateOf(read.cwd)
        if (st.refsFails) return undefined
        return new Map(numbers.flatMap((n): [number, Json][] => {
          if (st[`issue:${n}`]) return [[n, { __typename: 'Issue', issueState: st[`issue:${n}`] }]]
          if (!(n in st)) return []
          const pr = typeof st[n] === 'string' ? { state: st[n] } : st[n]
          return [[n, { __typename: 'PullRequest', state: pr.state, isDraft: pr.isDraft === true, headRefName: pr.headRefName ?? '' }]]
        }))
      }),
      byHeads: (ref, heads, read) => this.answer('pulls.byHeads', [ref, heads, read], ghArgv.byHeads(ref, heads, read), ref.host, () => {
        const st = stateOf(read.cwd)
        if (st.headsFails) return undefined
        return new Map(heads.map((head) => [head, ((st.list ?? []) as Json[]).filter((pr) => pr.headRefName === head).slice(0, HEADS_PAGE) as any]))
      }),
      list: (query, read) => this.answer('pulls.list', [query, read], ghArgv.list(query, read), 'github.com', () => {
        const st = stateOf(read?.cwd)
        if (query.fields === 'number,title,headRefName') return st.open ?? []
        if (st.listFails) return undefined
        // 상태를 적은 행은 열린 PR 만 묻는 조회에서 가린다
        const rows = ((st.list ?? []) as Json[]).filter((pr) => query.state !== 'open' || (pr.state ?? 'OPEN') === 'OPEN')
        return query.head === undefined ? rows : rows.filter((pr) => pr.headRefName === query.head)
      }),
    }
  }
}

// 작업 폴더의 state.json(없으면 빈 상태)으로 메모리 모델과 배포 실행 목록을 만들어 action 을 돌린다
export function withBoardGitHub<T>(dir: string, action: () => Promise<T>): Promise<T> {
  const file = join(dir, 'state.json')
  const st = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Json : {}
  const deployRuns = () => ({ code: 0, stdout: `${JSON.stringify(st.runs ?? [])}\n`, stderr: '', timedOut: false })
  return withOutside({ deployRuns }, () => withGitHub(new BoardGitHub(st, dir), action))
}
