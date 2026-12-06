#!/usr/bin/env node
// 맡음과 인계 테스트(claims*.spec.ts, handoff*.spec.ts)의 대역 gh. 이슈 댓글, 협업자 권한, 담당자, 이슈 제목만 흉내 낸다.
// 상태는 FAKE_GH_STATE 의 JSON 파일이고, 로그인 계정은 FAKE_GH_LOGIN(없으면 상태의 login)이다. 두 맥이 같은 파일을 함께 쓴다.
// 상태: { login, nextId, permissions: {계정: 권한}, fail: [인자에 든 글], inject: [{ login, body }], issues: { "o/r#1": { title, comments, assignees } }, calls: [] }
//   fail 의 글이 인자에 있으면 종료 코드 1 이다. inject 는 다음 댓글 달기 바로 앞에 끼워 넣는 댓글이다(거의 동시의 맡음).

import { readFileSync, writeFileSync } from 'node:fs'

type Comment = { id: number; login: string; body: string }
type Issue = { title: string; comments: Comment[]; assignees: string[] }
type State = { login: string; nextId: number; permissions: Record<string, string>; fail?: string[]; inject?: Array<{ login: string; body: string }>; issues: Record<string, Issue>; calls?: string[] }

export function fakeGhState(issues: Record<string, Partial<Issue>>, extra: Partial<State> = {}): State {
  const full: Record<string, Issue> = {}
  for (const [key, issue] of Object.entries(issues)) full[key] = { title: '기능 제목', comments: [], assignees: [], ...issue }
  return { login: 'jon890', nextId: 100, permissions: { jon890: 'admin' }, issues: full, calls: [], ...extra }
}

function main(argv: string[]): number {
  const file = process.env.FAKE_GH_STATE!
  const state = JSON.parse(readFileSync(file, 'utf8')) as State
  const save = () => writeFileSync(file, JSON.stringify(state, null, 1))
  const login = process.env.FAKE_GH_LOGIN || state.login
  state.calls = [...(state.calls ?? []), `${login}: ${argv.join(' ')}`]
  save()
  if (argv[0] !== 'api') return fail('대역 gh 는 api 만 안다')
  if ((state.fail ?? []).some((text) => argv.join(' ').includes(text))) return fail('대역 gh 실패')
  const rest = argv.slice(1)
  let method = 'GET'
  const fields: Record<string, string> = {}
  const words: string[] = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '-X') method = rest[++i]
    else if (rest[i] === '-f') {
      const [k, ...v] = rest[++i].split('=')
      fields[k] = v.join('=')
      if (method === 'GET') method = 'POST'
    } else if (rest[i] === '--jq') i++
    else if (rest[i] !== '--paginate') words.push(rest[i])
  }
  const path = words[0]
  const out = (text: string) => { process.stdout.write(text + '\n'); return 0 }
  if (path === 'user') return out(login)
  let m = /^repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/.exec(path)
  if (m) return state.permissions[m[2]] ? out(state.permissions[m[2]]) : fail('권한 없음')
  m = /^repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(path)
  if (m && method === 'PATCH') {
    const comment = Object.values(state.issues).flatMap((issue) => issue.comments).find((c) => c.id === Number(m![2]))
    if (!comment) return fail('댓글 없음')
    comment.body = fields.body
    save()
    return out(String(comment.id))
  }
  m = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)(\/comments|\/assignees)?$/.exec(path)
  if (!m) return fail(`모르는 경로: ${path}`)
  const issue = state.issues[`${m[1]}#${m[2]}`]
  if (!issue) return fail('이슈 없음')
  if (!m[3]) return out(issue.title)
  if (m[3] === '/assignees') {
    const who = fields['assignees[]']
    issue.assignees = method === 'DELETE' ? issue.assignees.filter((a) => a !== who) : [...new Set([...issue.assignees, who])]
    save()
    return out(m[2])
  }
  if (method === 'POST') {
    for (const extra of state.inject ?? []) issue.comments.push({ id: state.nextId++, ...extra })
    state.inject = []
    const id = state.nextId++
    issue.comments.push({ id, login, body: fields.body })
    save()
    return out(String(id))
  }
  return out(issue.comments.map((c) => JSON.stringify(c)).join('\n'))
}

function fail(message: string): number {
  process.stderr.write(message + '\n')
  return 1
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
