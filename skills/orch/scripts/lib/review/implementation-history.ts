// PR 을 구현한 실행. 맥의 띄우기 이력과 클라우드 작업의 기록을 함께 본다.
// 클라우드 작업은 띄우기 이력에 없고, 지시서의 Codex 대신 Claude 가 구현했을 수 있다(lib/cloud/model-pick.ts). 맥 이력만 보면 구현한 제공자가 자기 PR 을 리뷰한다.
//
//   PR 에 연결된 클라우드 작업   작업 표시나 세션 주소로 그 PR 을 만든 것이 확실하다. 이 작업을 구현자로 본다
//   브랜치만 같은 클라우드 작업  맥의 이력과 제공자가 다르면 어느 쪽이 만들었는지 모른다. unsure 로 알리고 정하지 않는다
import { cloudRecords, surePr, type CloudRecord } from "../cloud/records.ts"
import { launchHistory } from "../launch/launch-history.ts"
import { implementerOf, implementersOf, type Implementer } from "./review-spec.ts"

// all 은 리뷰 등급을 정할 때 볼 모든 구현 실행이다
export type Implementation = { found: Implementer | null; agents: string[]; all: Implementer[]; unsure: boolean }

// 실제 모델은 세션이 PR 본문에 적은 값이고, 없으면 띄운 값이다. dispatch 는 클라우드 작업의 id 다
const cloudWorker = (row: CloudRecord): Implementer => {
  const { model, effort } = row.actual ?? { model: row.work?.model ?? row.model, effort: row.effort }
  return { agent: row.provider ?? "claude", model, effort, dispatch: row.id }
}

export function implementationOf(repo: string, pr: number, branch: string): Implementation {
  const history = launchHistory(repo)
  const mac = implementersOf(history, branch)
  // 세션이 생기지 않은 작업과 다른 PR 을 만든 작업은 뺀다
  const clouds = cloudRecords(repo)
    .filter((row) => row.launchedAt !== null && row.failure === null && (row.pr === null ? row.branch === branch || row.specBranch === branch : row.pr === pr))
    .sort((a, b) => a.startedAt - b.startedAt)
  const linked = clouds.filter(surePr).map(cloudWorker)
  const maybe = clouds.filter((row) => !surePr(row)).map(cloudWorker)
  const all = [...mac, ...maybe, ...linked]
  const agents = [...new Set(all.map((row) => row.agent))]
  if (linked.length > 0) return { found: linked.at(-1)!, agents, all, unsure: false }
  const last = implementerOf(history, branch).found
  const unsure = maybe.length > 0 && new Set([...maybe, ...(last ? [last] : [])].map((row) => row.agent)).size > 1
  return { found: unsure ? null : (last ?? maybe.at(-1) ?? null), agents, all, unsure }
}
