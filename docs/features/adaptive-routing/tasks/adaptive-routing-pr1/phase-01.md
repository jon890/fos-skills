# Phase 01. 배정 비율과 기본 후보를 순수 함수로 고정한다

**Execution profile**: standard

## 목표

허용 후보의 순위만으로 배정 비율과 기본 후보 변경을 계산하는 순수 함수를 둔다. 스펙의 네 후보 예시, 동률, 순위 없음, 단독 1위와 공동 1위를 테스트로 고정한다.

**범위 외**: 카탈로그 읽기, 스냅샷 파일, 루프 호출, 띄우기, 추천 탭, 지시서 검사. 순위 식 `rankRoutingCohorts` 는 바꾸지 않는다.

## 컨텍스트

비율 식은 `docs/features/adaptive-routing/design.md` 의 "배정 비율" 과 "기본 후보" 다. 순위 1 은 `skills/orch/scripts/core/routing-score.ts` 의 `rank` 가 1 인 후보이고, 단독 1위는 그 집합의 길이가 1 인 경우다. `verdict === null` 이고 `rank` 가 숫자인 후보만 품질 기준을 통과한 것이다.

새 파일은 `skills/orch/scripts/lib/usage/routing-policy.ts` 다. 같은 폴더의 `routing-challengers.ts` 처럼 라우팅 계산을 두고, 새 패키지로 나누지 않는다. 순위 함수는 이 파일을 import 하지 않는다.

**요구사항**: REQ2, REQ3

**근거 문서**: `docs/features/adaptive-routing/spec.md`, `docs/features/adaptive-routing/design.md`

## 의도 메모

- 비율은 저장된 값을 합으로 나누지 않는다. 작업 제약으로 후보를 뺀 뒤 다시 적용하는 일은 PR 3 이 이 함수를 다시 호출한다.
- 후보 키 순서는 에이전트, 모델, effort 다. 비교는 그 세 값의 오름차순이다. effort 가 null 이면 같은 모델의 다른 effort 뒤에 둔다. 표의 effort 는 `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `기본` 이라 숫자 순서가 아니다.
- 순위가 없을 때 0.90 을 받을 조합은 호출자가 넘긴다. 이 phase 는 그 조합이 허용 집합에 있는지만 본다. 세대 선택과 계열 정식 id 변환은 phase 02 가 호출 전에 한다.
- 후보가 하나이고 그 후보가 순위가 있거나 0.90 의 수신자면 비율은 1 이다. 별도 분기를 두지 않고 같은 식으로 나온다.

## 작업 항목

### 1. `assignRatios` 와 `nextDefault`

`skills/orch/scripts/lib/usage/routing-policy.ts` 에 아래를 내보낸다.

```ts
export type PolicyCandidate = { agent: string; model: string; effort: string | null }

export type RankedShare = PolicyCandidate & { rank: number | null }

export type RatioRow =
  | { status: 'ready'; shares: Array<RankedShare & { ratio: number }> }
  | { status: 'withheld' }

export function assignRatios(candidates: RankedShare[], unrankedReceiver: PolicyCandidate | null): RatioRow

export type DefaultChange = { from: PolicyCandidate; to: PolicyCandidate; at: number; reason: string }

export function nextDefault(
  current: PolicyCandidate,
  soleFirst: PolicyCandidate | null,
  at: number,
): { default: PolicyCandidate; changed: DefaultChange | null }
```

`assignRatios` 규칙:

- 허용 후보 수를 N 이라 한다. N 이 0 이면 `{ status: 'withheld' }` 다.
- 각 후보의 탐색 몫은 `0.1 / N` 이다.
- `rank` 가 1 이상의 정수인 후보가 하나라도 있으면 나머지 0.9 를 순위 역수로 나눈다. 가중치는 `1 / rank` 다. 비율은 탐색 몫에 `0.9 * 가중치 / 순위가 있는 후보의 가중치 합` 을 더한 값이다. `rank` 가 null 인 후보는 탐색 몫만 받는다.
- 순위가 하나도 없으면 `unrankedReceiver` 가 후보 목록에 있을 때만 그 조합에 0.9 를 더한다. 같은 후보는 에이전트, `canonicalModel`, `canonicalEffort` 가 같을 때다. `canonicalModel` 과 `canonicalEffort` 는 `skills/orch/scripts/core/model-names.ts` 에 있다. 수신자가 없으면 `{ status: 'withheld' }` 다.
- 반환 `shares` 는 에이전트, 모델, effort 오름차순이다. effort 가 null 이면 그 모델의 다른 effort 뒤에 둔다. 합이 1 에서 부동소수점 오차 안으로 들어가게 마지막 후보에 나머지를 몰지 않는다. 식 그대로 둔다.
- 허용 후보 넷이고 순위가 1, 2, null, null 이면 비율은 0.625, 0.325, 0.025, 0.025 다.

`nextDefault` 규칙:

- `soleFirst` 가 null 이거나 현재 기본 후보와 같으면 `changed` 는 null 이고 기본 후보는 `current` 다.
- 다르면 기본 후보는 `soleFirst` 이고 `changed.reason` 은 `품질 기준을 통과한 단독 1위` 다. `at` 은 인자 시각이다.
- 공동 1위는 호출자가 `soleFirst` 에 null 을 넘겨 표현한다. 이 함수는 순위 배열을 다시 해석하지 않는다.

### 2. 테스트 `skills/orch/scripts/lib/usage/routing-policy.spec.ts`

node:test 와 `node:assert/strict` 를 쓴다. 자식 프로세스를 띄우지 않는다. 각 `test` 이름은 한국어로 시나리오를 쓴다.

- 네 후보 1, 2, 없음, 없음은 0.625, 0.325, 0.025, 0.025 이고 키 순서로 정렬된다. 절대 오차 `1e-10` 으로 비교하고 합과 1 의 차도 그 안이다.
- 같은 모델의 effort `high` 와 null 을 입력 순서와 상관없이 넣으면 반환은 `high` 가 null 보다 앞이다. 에이전트와 모델이 다르면 그 문자열 오름차순이 먼저다.
- 순위 1 이 둘이면 두 비율이 같다. 순위 2 가 있으면 1위 하나의 비율이 2위보다 크다.
- 순위가 없고 수신자가 허용 집합에 있으면 그 후보만 탐색 몫에 0.9 를 더한 값을 받는다.
- 순위가 없고 수신자가 없거나 허용 집합에 없으면 `status` 는 `withheld` 다.
- 후보가 하나이고 순위가 1 이면 비율은 1 이다.
- 단독 1위가 현재 기본 후보와 다르면 기본 후보가 바뀌고 `changed` 에 이전, 다음, 시각, 이유가 있다.
- 단독 1위가 이미 기본 후보이거나 `soleFirst` 가 null 이면 `changed` 는 null 이다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/usage/routing-policy.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/usage/routing-policy.ts` | 신규 |
| `skills/orch/scripts/lib/usage/routing-policy.spec.ts` | 신규 |
