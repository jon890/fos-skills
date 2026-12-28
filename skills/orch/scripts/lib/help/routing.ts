// routing 묶음의 도움말. 모델을 고르는 규칙은 `routing models` 가, 표를 고치고 비교하는 때는 묶음 안내가 갖는다.
// 표의 값과 고치는 법은 core/model-table.ts 에 있다.
import type { HelpDoc } from "./format.ts"

// `orch routing --help` 의 동작 목록 뒤에 붙는 글
export const ROUTING_GUIDE = `모델 고르기
  새 일을 맡기기 전에 orch routing models 로 행을 고른다. 고르는 규칙은 orch routing models --help 에 있다.
  Codex 에서 고를 수 있는 모델과 effort 는 codex debug models 로 본다. ~/.codex/models_cache.json 에는 새 모델이 빠진다.
출근한 동안(orch work on) 클라우드에서 시작할 때
  Codex 클라우드를 쓸 수 없는 저장소의 Codex 지시서는 Claude 로 시작한다. 할 일이 6개까지면 Sonnet high, 7개부터나 어려운 행, 모르는 일은 Opus high 다.
  merge.verification 이 있거나 제목과 목표, 할 일에 결제, 로그인, 인증, 권한, 삭제, 데이터 변경, 마이그레이션, 스키마, 저장 형식이 나오면 Opus 다.
  outside 나 routing.pins 로 정한 조합과 리뷰는 그대로다. 맥에서 Codex 로 하려면 cloud: false 다.
모델 표 고치기(행, 등급, 한도 대체, 단가)
  표는 scripts/core/model-table.ts 에 있고 머리 주석이 고치는 법을 갖는다. PR 로만 고친다. 단가는 공식 가격 문서를 확인하고 고친다.
  같은 계열의 새 세대: 비교하지 않는다. MODEL-TABLE-STALE 알림이 오면 작은 worker 로 고친다. 그 전에도 띄우기가 새 세대로 띄운다.
  처음 보는 계열: 표에 바로 넣지 않는다. 같은 지시서를 지금 모델과 함께 맡기는 비교를 행마다 5건 하고 사용자가 승인하면 넣는다. 절차와 판단 기준은 templates/model-compare-record.md, 숨긴 리뷰는 templates/spec-compare-review.md 를 복사해 쓴다.
  기록이 한 행에 열 건 쌓이거나 한 달이 지나면 orch routing report 와 recommend 로 그 행의 후보와 effort 를 다시 본다. 수치에는 측정일과 표본 수를 적는다.
`

export const ROUTING_MODELS: HelpDoc = {
  command: "orch routing models",
  purpose: `일의 내용으로 고를 모델 표를 낸다. 행 하나를 골라 그 행의 후보를 지시서 worker 칸에 그대로 적고 reason 에 고른 이유를 쓴다.
  어려운 일(hard-design, impl-hard)인지는 직접 판단하고 어려운 까닭을 reason 에 적는다.
  에이전트, 모델, effort 가운데 하나라도 후보와 다르면 outside 에 이유를 적는다. 사용자가 지정한 조합도 같다. 이때는 세대를 바꾸지 않는다. Codex 의 옛 세대를 적었고 계정이 새 세대를 받으면 MODEL-OUTDATED 로 거절하므로 지시서를 새 세대로 고친다. 저장소 설정 routing.pins 가 그 행에 고정한 조합은 outside 없이 쓴다.
  모델의 기본 effort 로 띄우려면 effort 에 "기본" 이라고 적는다.
  사용 한도는 이유로 적지 않는다. 후보를 그대로 적으면 띄우기가 바꾼다.
  결제와 잠금 경로, 사용자를 인터뷰하는 spec 단계에는 Grok 을 고르지 않는다. Codex 와 Claude 를 모두 쓸 수 없어(한도, 또는 Codex 의 hook 승인 대기) 띄우기가 Grok 으로 바꾼 것은 경고와 함께 그대로 둔다.
  서버 원격 조회가 필요하면 claude 로 고르고 outside 에 적는다.
  리뷰는 구현과 다른 제공자의, 구현 모델과 같은 등급 이상인 모델이다. orch spec review 가 고른다. 보안 리뷰는 늘 Claude 다.
  Haiku, luna, terra 는 성능이 낮아 표에 없다. outside 로는 쓸 수 있다.`,
  args: "[--grades] [--limits] [--prices] [--json]",
  options: [
    ["--grades", "등급과 등급마다의 리뷰 후보"],
    ["--limits", "한도에 걸렸을 때 바꾸는 순서"],
    ["--prices", "단가"],
    ["--json", "JSON"],
  ],
  exit: "0 성공, 2 사용법 오류",
}

export const ROUTING_REPORT: HelpDoc = {
  command: "orch routing report",
  purpose:
    "PR 실측 기록을 에이전트, 모델, 지침 행으로 묶어 시간, 재작업, 비용 추정을 낸다. 모델 표를 고칠 근거로 본다. 기록은 고치지 않고, 옛 Codex 기록을 보정할 값만 처음 부를 때 한 번 파일에 남긴다.",
  args: "[--repo DIR]... [--since YYYY-MM-DD] [--by-size | --compare] [--json | --full]",
  options: [
    ["--repo", "합칠 저장소. 여러 번 줄 수 있다"],
    ["--since", "PR 종료일(UTC)부터"],
    ["--by-size", "크기 구간으로도 묶는다"],
    ["--compare", "지침 행과 크기마다 모델을 나란히 낸다"],
    ["--json", "행 배열"],
    ["--full", "표로 낸다"],
  ],
  exit: "0 성공, 1 읽기 실패, 2 사용법 오류",
}

export const ROUTING_TASKS: HelpDoc = {
  command: "orch routing tasks",
  purpose: "PR 마다 토큰과 API 환산 비용을 한 줄씩 낸다. 값이 없으면 이유를 적는다. 기록은 고치지 않고, 옛 Codex 기록을 보정할 값만 처음 부를 때 한 번 파일에 남긴다.",
  args: "[--repo DIR]... [--since YYYY-MM-DD] [--json]",
  options: [
    ["--repo", "합칠 저장소. 여러 번 줄 수 있다"],
    ["--since", "PR 종료일(UTC)부터"],
    ["--json", "JSON"],
  ],
  exit: "0 성공, 1 읽기 실패, 2 사용법 오류",
}

export const ROUTING_RECOMMEND: HelpDoc = {
  command: "orch routing recommend",
  purpose: "모델 표의 한 행에 대해 하루 스냅샷의 후보 순위와 근거를 낸다. 모델 표를 바꾸지 않는다.",
  args: "--row <행> [--json]",
  options: [
    ["--row", "모델 표의 행(orch routing models)"],
    ["--json", "JSON"],
  ],
  exit: "0 조회 성공(판단 보류 포함), 1 조회 실패, 2 사용법 오류",
}
