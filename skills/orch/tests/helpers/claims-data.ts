// 맡음과 인계 테스트가 함께 쓰는 값과 GitHub 메모리 모델 상태. 프로세스를 띄우지 않는 테스트(handoff-world.ts)도 쓰도록 claims-fixture.ts 에서 뺐다.
import { claimBody, type Marker } from "../../scripts/lib/distribution/claims.ts"
import type { IssuesState } from "../fixtures/issues-github.ts"

type State = IssuesState
type Issue = IssuesState["issues"][string]

export function issuesState(issues: Record<string, Partial<Issue>>, extra: Partial<State> = {}): State {
  const full: Record<string, Issue> = {}
  for (const [key, issue] of Object.entries(issues)) full[key] = { title: "기능 제목", comments: [], assignees: [], ...issue }
  return { login: "jon890", nextId: 100, permissions: { jon890: "admin" }, issues: full, calls: [], ...extra }
}

export const ISSUE = "https://github.com/jon890/fos-skills/issues/7"
export const KEY = "jon890/fos-skills#7"
export const ME = { id: "env-me-1", name: "개인 맥" }
export const PEER = { id: "env-peer-1", name: "회사 맥" }

export function claimMarker(login: string, mac: { id: string; name: string }, extra: Partial<Marker> = {}): { login: string; body: string } {
  return { login, body: claimBody({ kind: "claim", mac: mac.id, name: mac.name, ...extra }, login) }
}
