// 정리 테스트의 GitHub 메모리 모델. cleanup-sweep.ts fixture 의 가짜 상태(FAKE_STATE)를 그대로 읽어 답한다.
// 테스트 본문은 fx.prs 같은 칸을 그대로 쓰고, 이 모델이 옛 가짜 gh 본문(FAKES.gh)과 같은 답을 포트 메서드로 준다.
//   prs        head 이름마다 [state, headRefOid, isCrossRepository?]. 번호는 늘 1 이다
//   gh_raw     head 이름마다 pr list --head 의 출력 글. 묶음 조회에서는 그 이름을 빼서 이름마다 다시 읽게 한다
//   pr_views   PR 번호마다 pr view 의 사실. 번호 묶음 조회의 state, headRefName 도 여기서 준다
//   rest       REST 주소마다의 답
//   pr_commits PR 번호마다 커밋 해시 목록(pr view --json commits)
//   open_bases, open_heads  열린 PR 의 base 와 head. closed_prs 는 작성자로 고르는 닫힌 PR 이다
//   late_open  head 이름. 열린 PR 만 head 로 다시 묻는 조회(삭제 직전 확인)에만 열린 PR 이 보인다
//   late_file  파일 경로. 삭제 직전 확인의 조회를 받는 동안 그 파일을 만든다
//   gh_user    현재 사용자. 빈 값이면 그 조회가 실패한다
//   gh_fail    모든 호출이 실패한다. gh_fail_on 은 포트가 만든 gh 명령줄에 그 조각이 들면 gh_fail_text 를 표준 오류로 내고 실패한다. graphql_fail 은 묶음 조회만 실패한다
// 호출은 끝난 뒤 `<메서드> <인자>` 줄(github-memory-model.ts 의 portCallLine)로 FAKE_LOG 에 붙는다.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { ghArgv } from '../../scripts/lib/github/gh-port.ts'
import type { Invocation } from '../../scripts/lib/github/gh-port.ts'
import { MemoryGitHub } from './github-memory-model.ts'
import type { MemoryFailure, MemoryMethod } from './github-memory-model.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts, PrListQuery, PrRow } from '../../scripts/lib/github/types.ts'
import { portCallLine } from './github-memory-model.ts'

type Json = Record<string, any>
const FAIL: MemoryFailure = { kind: 'exit', code: 1 }

export class CleanupGitHub extends MemoryGitHub {
  private readonly st: Json

  constructor(st: Json) {
    super({ user: st.gh_user || null, repo: { url: 'https://github.example/owner/repo' }, rest: st.rest ?? {} })
    this.st = st
    // 처리 기록 훑기의 닫힌 PR 묶음 조회. 옛 가짜 gh 는 별칭에 쪽 정보(pageInfo)를 담지 않아, 부르는 쪽이 이름마다 --head 로 다시 읽었다
    this.pulls = {
      ...this.pulls,
      closedByHeads: (ref, heads, read) => this.answer('pulls.closedByHeads', [ref, heads, read], ghArgv.closedByHeads(ref, heads, read), ref.host,
        () => ({ data: { repository: Object.fromEntries(heads.flatMap((head, i) => head in (st.gh_raw ?? {}) ? [] : [[`h${i}`, { nodes: this.headRows(head) }]])) } })),
    }
  }

  reload(st: Json): void {
    Object.assign(this.st, st)
  }

  protected override failureOf(method: MemoryMethod, call: Invocation): MemoryFailure | undefined {
    if (this.st.gh_fail) return FAIL
    const line = call.args.join(' ')
    if ((this.st.gh_fail_on ?? []).some((part: string) => line.includes(part))) return { ...FAIL, stderr: this.st.gh_fail_text ?? '' }
    if (this.st.graphql_fail && (method === 'pulls.byHeads' || method === 'pulls.byNumbers' || method === 'pulls.closedByHeads')) return FAIL
    return undefined
  }

  private headRows(head: string): PrRow[] {
    const p = this.st.prs?.[head] as unknown[] | undefined
    const author = head in (this.st.pr_authors ?? {}) ? { login: this.st.pr_authors[head] } : null
    return p ? [{ number: 1, state: String(p[0]), headRefOid: p[1], headRefName: head, baseRefName: p[3] ?? 'main', isCrossRepository: p.length > 2 && p[2], author }] : []
  }

  protected override byHead(head: string): PrRow[] | undefined {
    return head in (this.st.gh_raw ?? {}) ? undefined : this.headRows(head)
  }

  protected override pr(n: number | string): PrFacts | undefined {
    const view = this.st.pr_views?.[String(n)] as PrFacts | undefined
    const commits = this.st.pr_commits?.[String(n)] as string[] | undefined
    if (!view && !commits) return undefined
    return { url: `https://github.example/owner/repo/pull/${n}`, ...view, ...(commits ? { commits: commits.map((oid) => ({ oid })) } : {}) }
  }

  // 실제 gh 처럼 물은 칸(fields)만 준다. 부르는 쪽이 읽는 칸을 묻지 않았으면 테스트에서도 없다
  protected override listRows(query: PrListQuery): PrFacts[] | number | undefined {
    const rows = this.allRows(query)
    if (!Array.isArray(rows) || !query.fields) return rows
    const asked = new Set(query.fields.split(','))
    return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => asked.has(key))) as PrFacts)
  }

  private allRows(query: PrListQuery): PrFacts[] | number | undefined {
    if (query.head !== undefined) {
      const head = query.head
      if (query.state === 'open' && this.st.late_file) writeFileSync(this.st.late_file, 'late')
      if (query.state === 'open' && (this.st.late_open ?? []).includes(head)) {
        return [{ number: 2, state: 'OPEN', headRefName: head, headRefOid: this.st.prs?.[head]?.[1] ?? '1'.repeat(40), isCrossRepository: false }]
      }
      if (head in (this.st.gh_raw ?? {})) return JSON.parse(this.st.gh_raw[head]) as PrFacts[]
      if (query.state === 'all' && query.limit === 1 && query.fields === 'number') {
        const known = (this.st.closed_prs ?? []).find((p: Json) => p.headRefName === head)
        if (known) return [known]
      }
      if (query.state === 'closed' && query.fields.endsWith(',body')) {
        return (this.st.closed_prs ?? []).filter((p: Json) => p.headRefName === head).slice(0, query.limit)
      }
      return this.headRows(head).map(({ author, ...row }) => (author ? { ...row, author } : row))
    }
    if (query.base !== undefined) return (this.st.open_bases ?? []).includes(query.base) ? 1 : 0
    if (query.author !== undefined) {
      return (this.st.closed_prs ?? []).filter((p: Json) => p.author === query.author).slice(0, query.limit).map(({ author: _author, ...rest }: Json) => rest)
    }
    if (query.state === 'open') {
      return [
        ...(this.st.open_bases ?? []).map((b: string) => ({ baseRefName: b, headRefName: 'open-head', headRefOid: '0'.repeat(40) })),
        ...(this.st.open_heads ?? []).map((h: string) => ({ baseRefName: 'main', headRefName: h, headRefOid: this.st.prs?.[h]?.[1] ?? '1'.repeat(40) })),
      ]
    }
    return super.listRows(query)
  }
}

let live: CleanupGitHub | null = null

// 도는 중인 모델이 FAKE_STATE 를 다시 읽는다. 정리가 도는 사이 PR 이 바뀌는 것을 본뜬다
export function reloadCleanupGitHub(file: string): void {
  live?.reload(JSON.parse(readFileSync(file, 'utf8')) as Json)
}

// FAKE_STATE 가 있으면 그 상태의 정리 메모리 모델로 action 을 돌리고, 끝나면 포트 호출을 FAKE_LOG 에 붙인다
export function withCleanupGitHub<T>(env: NodeJS.ProcessEnv, action: () => Promise<T>): Promise<T> {
  if (!env.FAKE_STATE || !existsSync(env.FAKE_STATE)) return action()
  const memory = new CleanupGitHub(JSON.parse(readFileSync(env.FAKE_STATE, 'utf8')) as Json)
  const outer = live
  live = memory
  return withGitHub(memory, action).finally(() => {
    live = outer
    if (env.FAKE_LOG && memory.calls.length) appendFileSync(env.FAKE_LOG, memory.calls.map((call) => portCallLine(call) + '\n').join(''))
  })
}
