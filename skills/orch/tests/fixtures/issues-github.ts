// 이슈 추적, 맡음, 인계, 분배 테스트의 GitHub 메모리 모델. 상태 JSON 파일을 호출마다 읽고 써서 두 맥(자식 프로세스 여럿)이 같은 GitHub 를 본다.
// 상태 파일(GITHUB_ISSUES_STATE): { login, nextId, permissions: {계정: 권한}, issues: { "o/r#1": { title, body, state, reason, author, comments, assignees, pull_request } },
//   repos: { "o/r": { visibility, owner, ownerType, default_branch } }, files: { "o/r:<브랜치>:<경로>": 글 }, projects: [넣은 항목], calls: [] }
//   pulls: { 번호: PR 사실 }
//   fail: [글]           gh 인자(gh 구현이 만들 명령줄)에 그 글이 들면 그 호출은 종료 코드 1 로 실패한다
//   inject: [{login, body}]  다음 댓글 달기 바로 앞에 끼워 넣는 댓글이다(거의 동시의 맡음)
//   loseCreate            참이면 다음 이슈 만들기는 이슈를 만든 뒤 실패를 돌려준다(응답 놓침)
//   loseCompletionComment 참이면 다음 완료 댓글(orch-issue-close 표지)은 단 뒤 실패를 돌려준다
// 지금 계정은 GITHUB_ISSUES_LOGIN(없으면 상태의 login)이다. 호출은 calls 에 `<계정>: <gh 인자>` 줄로 남는다(gh 구현의 ghArgv 로 만든 인자).
// Project 넣기는 포트 밖 호출이라 withIssuesGitHub 가 withOutside 로 대신하고 projects 에 `<owner>/<번호> <주소>` 를 더한다.
import { readFileSync, writeFileSync } from 'node:fs'
import type { Invocation } from '../../scripts/lib/github/gh-port.ts'
import { withOutside } from '../../scripts/lib/github/outside.ts'
import type { RunResult } from '../../scripts/lib/proc.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { GitHub, PrFacts } from '../../scripts/lib/github/types.ts'
import { MemoryGitHub } from './github-memory-model.ts'
import type { MemoryFailure, MemoryIssue, MemoryMethod } from './github-memory-model.ts'

type RepoFacts = { visibility: string; owner: string; ownerType?: string; default_branch: string }
export type IssuesState = {
  login: string
  nextId: number
  permissions: Record<string, string>
  issues: Record<string, MemoryIssue & { created?: string }>
  repos?: Record<string, RepoFacts>
  files?: Record<string, string>
  pulls?: Record<string, PrFacts>
  projects?: string[]
  calls?: string[]
  fail?: string[]
  inject?: Array<{ login: string; body: string }>
  loseCreate?: boolean
  loseCompletionComment?: boolean
}

const FAIL: MemoryFailure = { kind: 'exit', code: 1, stderr: '대역 gh 실패\n' }

export class FileIssuesGitHub extends MemoryGitHub {
  private depth = 0
  private raw: IssuesState
  private readonly file: string
  private readonly who: string | undefined

  constructor(file: string, who = process.env.GITHUB_ISSUES_LOGIN) {
    super()
    this.file = file
    this.who = who
    this.raw = this.read()
    for (const group of ['repos', 'pulls', 'checks', 'issues'] as const) {
      const methods = this[group] as unknown as Record<string, (...args: unknown[]) => unknown>
      const wrapped: Record<string, (...args: unknown[]) => unknown> = {}
      for (const [name, method] of Object.entries(methods)) wrapped[name] = (...args) => this.session(() => method(...args))
      ;(this as unknown as Record<string, unknown>)[group] = wrapped
    }
    const issues = this.issues
    this.issues = {
      ...issues,
      create: (...args) => this.session(() => {
        const done = issues.create(...args)
        if (!done.ok || !this.raw.loseCreate) return done
        this.raw.loseCreate = false
        return { ok: false, failure: { kind: 'exit', code: 1, stdout: '', stderr: '대역 gh: 응답을 놓쳤다\n', command: `gh issue create --repo ${args[0]}` } }
      }),
      comment: (...args) => this.session(() => {
        const done = issues.comment(...args)
        if (!done.ok || !this.raw.loseCompletionComment || !args[2].includes('<!-- orch-issue-close ')) return done
        this.raw.loseCompletionComment = false
        return { ok: false, failure: { kind: 'exit', code: 1, stdout: '', stderr: '대역 gh: 댓글 작성 응답을 놓쳤다\n', command: `gh api repos/${args[0]}/issues/${args[1]}/comments` } }
      }),
    }
  }

  private read(): IssuesState {
    return JSON.parse(readFileSync(this.file, 'utf8')) as IssuesState
  }

  // 호출 하나를 파일 상태 위에서 돌리고 바뀐 상태를 되쓴다. 안쪽 호출(감싼 메서드가 부르는 메서드)은 같은 세션을 쓴다
  private session<T>(action: () => T): T {
    if (this.depth === 0) this.load()
    this.depth += 1
    try {
      return action()
    } finally {
      this.depth -= 1
      if (this.depth === 0) this.save()
    }
  }

  private load(): void {
    this.raw = this.read()
    const facts = Object.fromEntries(Object.entries(this.raw.repos ?? {}).map(([slug, repo]) =>
      [slug.toLowerCase(), { visibility: repo.visibility, owner: { login: repo.owner, type: repo.ownerType ?? 'User' }, default_branch: repo.default_branch }]))
    Object.assign(this.state, {
      user: this.who || this.raw.login, permissions: this.raw.permissions ?? {}, issues: this.raw.issues ?? {}, nextId: this.raw.nextId ?? 100,
      repoFacts: facts, contents: this.raw.files ?? {}, prs: this.raw.pulls ?? {},
    })
  }

  private save(): void {
    this.raw.issues = this.state.issues as IssuesState['issues']
    this.raw.nextId = this.state.nextId
    writeFileSync(this.file, JSON.stringify(this.raw, null, 1))
  }

  protected override login(): string {
    return this.state.user ?? 'me'
  }

  protected override beforeComment(issue: MemoryIssue): void {
    for (const extra of this.raw.inject ?? []) issue.comments.push({ id: this.state.nextId++, ...extra })
    this.raw.inject = []
  }

  // 모든 호출을 기록하고 fail 의 글이 든 호출을 실패시킨다
  protected override failureOf(_method: MemoryMethod, call: Invocation): MemoryFailure | undefined {
    const line = call.args.join(' ')
    this.raw.calls = [...(this.raw.calls ?? []), `${this.login()}: ${line}`]
    return (this.raw.fail ?? []).some((text) => line.includes(text)) ? FAIL : undefined
  }

  // Project 넣기(포트 밖 호출). gh 와 같은 결과 꼴이다
  projectItemAdd(project: { owner: string; number: string }, url: string): RunResult {
    return this.session(() => {
      const line = ['project', 'item-add', project.number, '--owner', project.owner, '--url', url, '--format', 'json'].join(' ')
      this.raw.calls = [...(this.raw.calls ?? []), `${this.login()}: ${line}`]
      if ((this.raw.fail ?? []).some((text) => line.includes(text))) return { code: 1, stdout: '', stderr: '대역 gh 실패\n', timedOut: false }
      this.raw.projects = [...(this.raw.projects ?? []), `${project.owner}/${project.number} ${url}`]
      return { code: 0, stdout: '{"id":"item"}\n', stderr: '', timedOut: false }
    })
  }
}

// 상태 파일의 메모리 모델로 action 을 돌린다. Project 넣기도 같은 상태에 남긴다
export function withIssuesGitHub<T>(file: string, action: () => T, login?: string): T {
  const memory = new FileIssuesGitHub(file, login)
  return withOutside({ projectItemAdd: (project, url) => memory.projectItemAdd(project, url) }, () => withGitHub(memory as GitHub, action))
}
