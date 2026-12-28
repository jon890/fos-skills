// 모델을 고르는 표의 원본: 행과 후보, 등급, 한도 대체 순서, 단가. 사람은 `orch routing models` 로 본다.
//
// 고치는 법
//     표는 PR 로만 고친다. 루프와 띄우기는 이 값을 읽기만 한다.
//     Codex 의 새 세대: MODEL_ROWS, MODEL_GRADES, MODEL_LIMITS 에서 옛 세대를 바꾸고 MODEL_PRICES 에 새 줄을 더한다.
//     Claude 의 새 세대: 위와 같고 model-names.ts 의 CURRENT_FAMILY_IDS 와 아래 CLOUD_CLAUDE 도 함께 바꾼다.
//     새 계열: 비교와 사용자 승인을 거친 뒤 넣는다(templates/model-compare-record.md). MODEL_GRADES 에도 넣는다. 빠지면 model-grade.spec.ts 가 실패한다.
//     basis 에는 근거(실측 값이나 사용자 결정과 날짜)를 적는다. 실측은 측정일과 표본 수를 docs/features/routing/model-measurement/evidence.md 에 남긴다.
// 상주 루프는 origin 기본 브랜치의 이 파일을 글로 받아 MODEL_ROWS 를 읽는다(loop/model-watch.ts 의 rowsFromSource).
// id 와 candidates 를 지금 꼴(문자열 상수와 claude, codex, grok 호출)로 둔다.
import type { Price } from "./task-cost.ts"

export type Agent = "claude" | "codex" | "grok"
export type Entry = { agent: Agent; model: string; effort: string | null }
export type RowWorker = { agent: Agent; model: string; effort: string }

export const claude = (model: string, effort: string): RowWorker => ({ agent: "claude", model, effort })
export const codex = (model: string, effort: string): RowWorker => ({ agent: "codex", model, effort })
export const grok = (model: string, effort: string): RowWorker => ({ agent: "grok", model, effort })
const anyEffort = (agent: Agent, model: string): Entry => ({ agent, model, effort: null })

// ---- 일의 내용으로 고르는 행 -------------------------------------------------------------------------------------
// 근거의 실측은 2026-12-16 기준이고 비용은 PR 하나당 API 환산 금액이다
export type ModelRow = { id: string; work: string; candidates: readonly RowWorker[]; basis: string }

export const MODEL_ROWS: readonly ModelRow[] = [
  {
    id: "impl-planned",
    work: "계획서가 수정 위치와 검증 명령을 정한 구현",
    candidates: [codex("gpt-6.2-sol", "medium")],
    basis: "$4.28, CI 실패 0.27회. Codex low $8.80, Claude $12.77",
  },
  {
    id: "impl-explore",
    work: "저장소를 탐색해야 하는 여러 파일 구현",
    candidates: [codex("gpt-6.2-sol", "medium")],
    basis: "$5.36 대 Claude $8.68, 첫 리뷰 심각 지적 0 대 0.35회",
  },
  {
    id: "small-fix",
    work: "수정 위치가 정해진 작은 코드 수정. 분기나 상태가 있는 것",
    candidates: [codex("gpt-6.2-sol", "low")],
    basis: "$1.79 대 Claude $2.88, Grok $7.69",
  },
  {
    id: "simple-apply",
    work: "정해진 문구나 줄만 바꾸는 문서 수정, 설정 한 줄, 리뷰 지적 단순 반영",
    candidates: [claude("claude-sonnet-5-6", "low")],
    basis: "사용자 결정(2026-12-22), 성능이 낮은 모델을 뺐다",
  },
  {
    id: "design",
    work: "일반 기능의 technical-design, spec 인터뷰, 문단이나 규칙을 새로 쓰는 문서 일",
    candidates: [codex("gpt-6.2-sol", "medium")],
    basis: "$3.56 대 Claude $6.65. Claude 는 품질 하한 미달",
  },
  {
    id: "hard-design",
    work: "어려운 디버깅, 계약 설계, 데이터 마이그레이션",
    candidates: [codex("gpt-6.3-astra", "medium")],
    basis: "사용자 결정(2026-12-16)",
  },
  {
    id: "impl-hard",
    work: "여러 모듈에 걸친 큰 구조 정리처럼 정말 어려운 구현",
    candidates: [codex("gpt-6.3-astra", "medium")],
    basis: "사용자 결정(2026-12-16)",
  },
  {
    id: "visual",
    work: "화면이나 이미지를 보고 판정, 브라우저나 앱 조작",
    candidates: [claude("claude-sonnet-5-6", "low")],
    basis: "실측 없음. 기존 1순위 유지",
  },
  {
    id: "ui-design",
    work: "화면과 보고서의 UI 시안, 화면 구성 설계",
    candidates: [claude("claude-opus-5-6", "high")],
    basis: "머지율과 비용으로 디자인 품질을 재기 어려워 사용자 결정(2026-12-16)",
  },
  {
    id: "review",
    work: "리뷰와 검증",
    candidates: [claude("claude-sonnet-5-6", "high"), codex("gpt-6.2-sol", "medium")],
    basis: "구현한 쪽과 다른 제공자를 고르고, 구현 모델보다 낮으면 등급 표에서 올린다",
  },
  {
    id: "security-review",
    work: "공격 경로를 재현하는 보안 리뷰",
    candidates: [claude("claude-sonnet-5-6", "high")],
    basis: "Claude 만 고르고, 구현 모델보다 낮으면 등급 표의 Claude 로 올린다",
  },
]

// ---- 클라우드에서 맡길 Claude -------------------------------------------------------------------------------------
// 출근한 동안 클라우드에서 시작하는 일의 기준이다(사용자 결정 2026-12-27). 고르는 순서는 lib/cloud/model-pick.ts 가 갖는다.
// hard 는 할 일 수로 정한 크기가 large 이거나(7개 이상, core/routing-candidates.ts 의 sizedByTodos), 위험하거나(lib/cloud/model-pick.ts 의 riskOf), hardRows 의 행이거나, 알 수 없는 일이다. easy 는 나머지다
export const CLOUD_CLAUDE: { easy: RowWorker; hard: RowWorker; hardRows: readonly string[] } = {
  easy: claude("claude-sonnet-5-6", "high"),
  hard: claude("claude-opus-5-6", "high"),
  hardRows: ["hard-design", "impl-hard"],
}

// ---- 등급 -------------------------------------------------------------------------------------------------------
// 리뷰 모델은 구현 모델과 같은 등급 이상이다(사용자 결정 2026-12-18). 숫자가 클수록 높다.
// effort 를 적은 모델은 그 effort 이상일 때 그 등급이다. 같은 계열의 새 세대는 같은 등급으로 본다.
// reviewers 는 그 등급 구현의 리뷰에서 등급이 낮아도 거절하지 않는 모델이다. 시작 전 검사, 한도 대체, 다시 띄우기가 같은 규칙을 쓴다
export type GradeRow = { grade: number; models: readonly Entry[]; reviewers: readonly RowWorker[] }

export const MODEL_GRADES: readonly GradeRow[] = [
  {
    grade: 4,
    models: [anyEffort("claude", "claude-fable-5-2"), anyEffort("codex", "gpt-6.3-astra")],
    // 3등급인 Opus high 도 4등급 구현의 리뷰로 받는다(사용자 결정 2026-12-22)
    reviewers: [claude("claude-opus-5-6", "high"), codex("gpt-6.3-astra", "medium")],
  },
  {
    grade: 3,
    models: [anyEffort("claude", "claude-opus-5-6"), codex("gpt-6.2-sol", "high"), grok("grok-4.7", "high")],
    reviewers: [claude("claude-opus-5-6", "high"), codex("gpt-6.2-sol", "high")],
  },
  {
    grade: 2,
    models: [anyEffort("claude", "claude-sonnet-5-6"), anyEffort("codex", "gpt-6.2-sol")],
    reviewers: [claude("claude-sonnet-5-6", "high"), codex("gpt-6.2-sol", "medium")],
  },
]

// ---- 한도에 걸렸을 때의 대체 ---------------------------------------------------------------------------------------
// 기본 순서는 Codex, Claude, Grok 이다. Grok 은 두 제공자를 모두 쓸 수 없을 때(한도, 또는 Codex 의 hook 승인 대기)만 쓰는 마지막 대체다(사용자 결정 2026-12-25).
// same 은 띄우기가 적힌 순서대로 보는 대체다. Grok 은 어디에 적었든 나머지를 모두 본 뒤에 본다.
// 등급이 낮은 모델도 들어 있어, 리뷰를 바꿔 띄울 때는 구현 모델보다 낮은 것을 뺀다. same 의 same 으로 이어 갈 때는 처음 모델보다 낮은 것을 뺀다.
// lower 는 코디네이터가 직접 고를 때만 쓰는 한 단계 아래 모델이다. null 이면 한도가 풀릴 때까지 기다린다.
// effort 가 null 인 from 은 그 모델의 다른 줄에 맞는 effort 가 없을 때 쓴다. effort 가 null 인 same 은 걸린 모델의 effort 를 따른다
export type LimitRow = { from: Entry; same: readonly Entry[]; lower: Entry | null }

const LAST = grok("grok-4.7", "high")

export const MODEL_LIMITS: readonly LimitRow[] = [
  {
    from: anyEffort("claude", "claude-opus-5-6"),
    same: [codex("gpt-6.2-sol", "high"), codex("gpt-6.2-sol", "medium"), LAST],
    lower: anyEffort("claude", "claude-sonnet-5-6"),
  },
  { from: codex("gpt-6.2-sol", "high"), same: [anyEffort("claude", "claude-opus-5-6"), LAST], lower: codex("gpt-6.2-sol", "medium") },
  { from: codex("gpt-6.2-sol", "medium"), same: [claude("claude-sonnet-5-6", "high"), LAST], lower: null },
  { from: anyEffort("claude", "claude-sonnet-5-6"), same: [anyEffort("codex", "gpt-6.2-sol"), LAST], lower: null },
  { from: codex("gpt-6.2-sol", "low"), same: [anyEffort("claude", "claude-sonnet-5-6"), LAST], lower: null },
  { from: anyEffort("codex", "gpt-6.2-sol"), same: [anyEffort("claude", "claude-sonnet-5-6"), LAST], lower: null },
  {
    from: anyEffort("claude", "claude-fable-5-2"),
    same: [codex("gpt-6.3-astra", "medium"), codex("gpt-6.2-sol", "medium"), claude("claude-opus-5-6", "medium"), LAST],
    lower: anyEffort("claude", "claude-sonnet-5-6"),
  },
  { from: anyEffort("codex", "gpt-6.3-astra"), same: [anyEffort("claude", "claude-fable-5-2"), LAST], lower: anyEffort("claude", "claude-opus-5-6") },
]

export type ModelTable = { rows: readonly ModelRow[]; grades: readonly GradeRow[]; limits: readonly LimitRow[] }
export const MODEL_TABLE: ModelTable = { rows: MODEL_ROWS, grades: MODEL_GRADES, limits: MODEL_LIMITS }

// ---- 단가 -------------------------------------------------------------------------------------------------------
// 1M 토큰당 달러. 사람이 공식 가격 문서를 확인하고 고친다. 자동으로 가져오는 공식 경로가 없다.
//     model 은 실측 기록의 effective.model 을 맞춘 값이다(model-names.ts 의 canonicalModel).
//     null 은 제공자가 따로 받지 않는 항목이라 비용에 더하지 않는다. 표에 없는 모델은 0 이 아니라 "단가 없음" 이다. 다른 세대의 단가로 추정하지 않는다.
//     Haiku 의 10만 토큰 넘는 요청 단가와 Fast mode 단가는 요청 단위 정보가 없어 쓰지 않는다.
//     옛 세대의 줄은 지난 기록의 비용 계산에 쓰므로 지우지 않는다.
export type PriceRow = Price & { model: string; checked: string; source: string }

// 기록에 캐시 수명이 없어 캐시 쓰기는 5분 쓰기 단가(입력의 1.25배)로 둔 추정이다
const CLAUDE_PRICING = "https://platform.claude.com/docs/en/about-claude/pricing (캐시 쓰기는 5분 기준 추정)"
const OPENAI_PRICING = "https://developers.openai.com/api/docs/pricing"
// 20만 토큰 이상이면 그 요청의 모든 토큰이 두 배이지만, 요청 크기를 기록하지 않아 그 배수는 쓰지 않는다
const GROK_PRICING = "https://docs.grok.com/docs/models (20만 토큰 미만 구간 기준, 이상이면 두 배)"

export const MODEL_PRICES: readonly PriceRow[] = [
  { model: "claude-opus-5-6", input: 4, output: 20, cache_read: 0.2, cache_write: 5, checked: "2026-12-22", source: CLAUDE_PRICING },
  { model: "claude-sonnet-5-6", input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, checked: "2026-12-22", source: CLAUDE_PRICING },
  { model: "claude-opus-5-5", input: 4, output: 20, cache_read: 0.2, cache_write: 5, checked: "2026-11-06", source: CLAUDE_PRICING },
  { model: "claude-sonnet-5-5", input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, checked: "2026-11-06", source: CLAUDE_PRICING },
  { model: "claude-haiku-5-5", input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125, checked: "2026-11-06", source: CLAUDE_PRICING },
  { model: "claude-fable-5-2", input: 8, output: 40, cache_read: 0.2, cache_write: 10, checked: "2026-11-27", source: CLAUDE_PRICING },
  { model: "gpt-6.3-astra", input: 8, output: 40, cache_read: 0.4, cache_write: null, checked: "2026-12-12", source: OPENAI_PRICING },
  { model: "gpt-6.2-astra", input: 8, output: 40, cache_read: 0.4, cache_write: null, checked: "2026-11-27", source: OPENAI_PRICING },
  { model: "gpt-6.2-sol", input: 2, output: 10, cache_read: 0.1, cache_write: null, checked: "2026-11-27", source: OPENAI_PRICING },
  { model: "gpt-6-astra", input: 10, output: 50, cache_read: 1, cache_write: null, checked: "2026-11-06", source: OPENAI_PRICING },
  { model: "gpt-6.1-sol", input: 2, output: 10, cache_read: 0.1, cache_write: null, checked: "2026-11-06", source: OPENAI_PRICING },
  { model: "gpt-6.1-terra", input: 1, output: 5, cache_read: 0.05, cache_write: null, checked: "2026-11-06", source: OPENAI_PRICING },
  { model: "gpt-6-luna", input: 0.1, output: 0.5, cache_read: 0.01, cache_write: null, checked: "2026-11-06", source: OPENAI_PRICING },
  { model: "grok-4.7", input: 2, output: 6, cache_read: 0.5, cache_write: null, checked: "2026-12-16", source: GROK_PRICING },
]
