// 머지 뒤 마무리 테스트(scripts/queue/finish-pr.spec.ts)의 GitHub 메모리 모델. FAKE_STATE 파일을 호출마다 읽고 옛 가짜 gh 와 같은 뜻으로 답한다.
//   pr        { state, merge(머지 커밋), branch, title, body, head } 가 PR 사실이다. 번호는 물은 번호 그대로다
//   prs       번호마다 pr 과 다른 값. { 78: { state: 'OPEN' } }
//   routing   있으면 createdAt 을 묻는 PR 조회와 목록 조회가 이 행을 답한다(경로 기록)
//   open      열린 PR 목록. merged 는 --head 로 물은 브랜치 가운데 머지된 PR 이 있는 이름이다. listFails 면 목록 조회가 실패한다
//   runs      배포 workflow 의 실행 목록(포트 밖 호출이라 withFinishGitHub 가 withOutside 로 준다)
// 호출은 FAKE_LOG 에 `gh <gh 인자>` 줄로 적는다(gh 구현의 ghArgv 로 만든 인자). 모르는 조회는 404 다.
import { appendFileSync, readFileSync } from 'node:fs'
import type { Invocation } from '../../scripts/lib/github/gh-port.ts'
import { withOutside } from '../../scripts/lib/github/outside.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts, PrListQuery } from '../../scripts/lib/github/types.ts'
import { MemoryGitHub } from './github-memory-model.ts'
import type { MemoryFailure, MemoryMethod } from './github-memory-model.ts'

type Json = Record<string, any>

const state = (): Json => JSON.parse(readFileSync(process.env.FAKE_STATE!, 'utf8')) as Json
const log = (line: string) => { if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, line + '\n') }

function prFacts(n: number | string, pr: Json): PrFacts {
  return {
    number: Number(n), state: pr.state, mergeCommit: pr.merge ? { oid: pr.merge } : null, headRefName: pr.branch, body: pr.body || '', title: pr.title,
    headRefOid: pr.head, author: { login: 'me' }, isDraft: false, url: `https://git.example.com/owner/repo/pull/${n}`, baseRefName: 'main',
  }
}

export class FinishGitHub extends MemoryGitHub {
  constructor() {
    super()
    const viewJson = this.pulls.viewJson
    this.pulls = {
      ...this.pulls,
      // createdAt 을 묻는 조회(경로 기록)는 routing 행이다. 꼴(shape)은 메모리 모델의 viewJson 이 읽는다
      viewJson: (n, fields, read = {}) => {
        const st = state()
        this.routed = fields.includes('createdAt') && st.routing ? st.routing as PrFacts : null
        return viewJson(n, fields, read)
      },
    }
  }

  private routed: PrFacts | null = null

  protected override failureOf(method: MemoryMethod, call: Invocation): MemoryFailure | undefined {
    log(`gh ${call.args.join(' ')}`)
    return method === 'pulls.list' && state().listFails ? { kind: 'exit', code: 1 } : undefined
  }

  protected override pr(n: number | string): PrFacts | undefined {
    const st = state()
    return this.routed ?? prFacts(n, { ...st.pr, ...st.prs?.[n] })
  }

  protected override listRows(query: PrListQuery): PrFacts[] | number | undefined {
    const st = state()
    if (query.fields.includes('createdAt') && st.routing) return [st.routing]
    if (query.head === undefined) return st.open ?? []
    return ((st.merged ?? []) as string[]).includes(query.head) ? [{ number: 1 }] : []
  }
}

// 마무리 명령을 이 모델과 배포 실행 목록 대역 안에서 돌린다
export function withFinishGitHub<T>(action: () => T): T {
  const memory = new FinishGitHub()
  return withOutside({
    deployRuns: (q, read) => {
      log(`gh ${['run', 'list', '--branch', q.branch, '--workflow', q.workflow, '--limit', '15', '--json', 'headSha,status,conclusion'].join(' ')}`)
      void read
      return { code: 0, stdout: JSON.stringify(state().runs) + '\n', stderr: '', timedOut: false }
    },
  }, () => withGitHub(memory, action))
}
