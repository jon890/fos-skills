// 클라우드에서 시작하는 일을 맡길 Claude 모델을 일의 종류와 크기로 정한다. 모델과 어려운 행은 core/model-table.ts 의 CLOUD_CLAUDE 에 있다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「맡길 모델」.
//
//   위험한 일  지시서의 merge.verification 으로 안다. 이 칸이 없으면 제목과 목표, 할 일에서 위험한 일의 낱말(RISK)을 찾는다.
//              낱말은 Opus 로 올리는 데만 쓴다. 낱말이 없다고 Sonnet 으로 내리지 않는다. 문서 삭제처럼 위험하지 않은 일이 Opus 로 가는 것은 받아들인다
//   크기       할 일 수로 정한 등급(core/routing-candidates.ts 의 sizedByTodos)이다. 담당 파일 수는 보지 않는다
//   모르는 일  모델 표에 없는 행이거나 할 일을 세지 못했으면 위험한 일과 같이 다룬다
import { sameWorker } from "../../core/model-names.ts"
import { CLOUD_CLAUDE, MODEL_TABLE, type RowWorker } from "../../core/model-table.ts"
import { sizedByTodos } from "../../core/routing-candidates.ts"
import type { ModelSwap } from "../launch/launch-wait-row.ts"
import { measureInput } from "../launch/work-assignment.ts"
import type { InputSize } from "../launch/work-assignments.schema.ts"
import { outsideFences } from "../spec/common-rules.ts"
import { modelRowIds, routingPin } from "../spec/selection.ts"
import type { FrontmatterRead, SpecFrontmatter } from "../spec/spec-frontmatter.ts"

type Spec = Pick<Extract<FrontmatterRead, { format: "frontmatter" }>, "meta" | "title" | "body">
export type ModelPick = { worker: RowWorker; why: string }
export type Work = { row: string; risk: string | null; size: Pick<InputSize, "todo_count" | "reason"> | null }

// 위험한 일의 낱말. 한국어는 조사나 합성어가 붙어도 찾는다. 영어는 변화형과 이름 가운데(isDeleted)에 든 것도 찾고 author 는 뺀다.
// "제거" 와 떨어져 있는 "데이터 … 변경" 은 위험하지 않은 일에도 흔해 넣지 않는다. "지우다" 는 같은 문장에서 데이터, 계정, 회원 뒤에 올 때만 찾는다
const RISK =
  /결제|로그인|인증|권한|삭제|마이그레이션|스키마|저장\s*형식|데이터(?:를|의)?\s*(?:변경|수정|이전)|(?:데이터|계정|회원)[^.!?\n]{0,30}지[우운울움웁워웠]|payment|login|auth(?!or(?!i))|permission|delet(?:e|ing|ion)|migrat(?:e|ing|ion)/i

// 할 일이 적힌 글. 첫 `## ` 절 앞과, 이름에 목표나 할 일이 든 절이다. "테스트를 삭제하지 않는다" 같은 주의가 든 지킬 것, 완료 기준, 배경은 보지 않는다.
// 두 절이 모두 없으면 어디에 일이 적혔는지 몰라 본문 전체다
function workText(body: string): string {
  const lines = body.split(/\r?\n/)
  const heading = outsideFences(lines).map((line) => /^##\s+(.*)/.exec(line)?.[1])
  const names = (name: string) => /목표|할 일/.test(name)
  if (!heading.some((name) => name !== undefined && names(name))) return body
  let seen = true
  return lines.filter((_, at) => (seen = heading[at] === undefined ? seen : names(heading[at]))).join("\n")
}

function riskOf({ meta, title, body }: Spec): string | null {
  if (meta.merge?.verification !== undefined) return "독립 검증이 필요한 일(merge.verification)이다"
  const word = RISK.exec(`${title ?? ""}\n${workText(body)}`)?.[0]
  return word ? `제목이나 목표, 할 일에 위험한 일의 낱말(${word})이 있다` : null
}

export function pickClaude({ row, risk, size }: Work): ModelPick {
  const hard = (why: string): ModelPick => ({ worker: CLOUD_CLAUDE.hard, why })
  if (risk) return hard(risk)
  if (CLOUD_CLAUDE.hardRows.includes(row)) return hard(`어려운 일의 행(${row})이다`)
  if (!modelRowIds(MODEL_TABLE).includes(row)) return hard(`행 ${row} 이 모델 표에 없어 어려운지 알 수 없다`)
  // 파일 수까지 센 등급은 빼고 할 일 수로만 정한다
  const bucket = size && sizedByTodos({ todo_count: size.todo_count, reason: size.reason, bucket: null as string | null }).bucket
  if (!bucket) return hard("할 일 수로 크기를 정하지 못했다")
  const why = `할 일이 ${size.todo_count}개다`
  return bucket === "large" ? hard(why) : { worker: CLOUD_CLAUDE.easy, why }
}

// 리뷰와 검증은 구현한 쪽과 다른 제공자가 봐야 해서 기준을 적용하지 않는다. 읽기만 하는 리뷰는 kind 가 work 이고 행으로만 안다
const reviews = ({ kind, worker }: SpecFrontmatter): boolean => kind === "review" || kind === "verify" || worker.row === "review" || worker.row === "security-review"

function pickFor(repo: string, spec: Spec): ModelPick {
  let size: InputSize | null
  try {
    // 할 일은 본문에만 있다. 등급에 쓰지 않는 담당 파일 수는 재지 않는다
    size = measureInput(repo, "", spec.body)
  } catch {
    size = null
  }
  return pickClaude({ row: spec.meta.worker.row, risk: riskOf(spec), size })
}

// Codex 지시서를 클라우드에서 대신 맡을 Claude. 바꾸지 않는 지시서면 kept 가 그 이유다. 지시서 파일은 고치지 않는다.
// 사용자가 에이전트를 정한 지시서는 worker.outside 와 저장소 설정 routing.pins 로 안다. 띄우기가 사람이 고른 모델을 지킬 때 보는 칸과 같다
export function swapCodex(repo: string, spec: Spec): { swap: ModelSwap } | { kept: string } {
  const { agent, model, effort, row, outside } = spec.meta.worker
  if (reviews(spec.meta)) return { kept: "리뷰와 검증은 구현한 쪽과 다른 제공자가 봐야 해서 Claude 로 바꾸지 않는다" }
  if (outside !== undefined) return { kept: "지시서가 worker.outside 로 정한 에이전트라 Claude 로 바꾸지 않는다" }
  const pin = routingPin(repo, row)
  if (pin && sameWorker(spec.meta.worker, pin)) return { kept: "저장소 설정 routing.pins 로 정한 에이전트라 Claude 로 바꾸지 않는다" }
  const { worker, why } = pickFor(repo, spec)
  return { swap: { from: { agent, model, effort }, to: worker, reason: why } }
}

// Claude 지시서의 모델이 기준과 다를 때 시작 줄에 붙일 권장. 모델은 바꾸지 않는다. 같으면 null 이다
export function claudeAdvice(repo: string, spec: Spec): string | null {
  const own = spec.meta.worker
  if (own.agent !== "claude" || reviews(spec.meta)) return null
  const { worker, why } = pickFor(repo, spec)
  return sameWorker(own, worker) ? null : `지시서의 ${own.model} ${own.effort} 로 시작한다. 권장 모델은 ${worker.model} ${worker.effort} 다(${why})`
}
