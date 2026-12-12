# Phase 01. 모델 이름을 core 로 옮기고 단가표와 비용 계산을 둔다

**Execution profile**: standard

## 목표

모델별 단가표 파일 하나를 플러그인에 두고 집계 명령의 비용이 그 표를 읽게 한다. 뒤 phase 의 비용과 한도 비율 계산이 이 계산을 쓴다.

**범위 외**: 토큰 판독 변경(phase 2), 한도 비율(phase 4), 화면과 추천 점수(PR 2, PR 3).

## 컨텍스트

**요구사항**: REQ4

**근거 문서**: `docs/features/smart-routing/spec.md`, `docs/features/smart-routing/design.md` 의 "단가표", "책임과 경계"

- 지금 `skills/orch/scripts/lib/routing-report.ts` 가 `readPrices`(evidence.md 표), `CACHE_READ`, `CACHE_WRITE`, `pricedModel`(계열 추정)로 비용을 낸다.
- `FAMILY_IDS`, `canonicalModel` 은 같은 파일, `sameFamily` 는 `lib/model-generation.ts`, `sameWorker` 는 `lib/selection.ts` 안 함수다.
- 표 판독 꼴은 `lib/limit-table.ts` 를 따른다.

## 의도 메모

- 계열 추정 단가는 없앤다. 표에 없는 Codex 모델의 집계 비용은 빈 값이 된다(스펙 REQ4).
- Grok 단가는 공식 값을 확인하지 못해 넣지 않는다. Grok 비용은 "단가 없음" 이다.
- Codex 캐시 쓰기는 청구하지 않아 `-` 다.

## 작업 항목

### 1. `skills/orch/scripts/core/model-names.ts` 신규

`FAMILY_IDS`, `canonicalModel`, `parseModel`, `compareGeneration`, `sameFamily`, `sameWorker` 를 둔다. `canonicalModel` 은 Grok 의 `grok-4.7-build` 같은 꼬리를 떼어 `grok-4.7` 로 맞춘다. `lib/model-generation.ts`, `lib/routing-report.ts`, `lib/selection.ts` 는 다시 내보내거나 import 한다.

### 2. `skills/orch/references/model-prices.md` 와 `skills/orch/scripts/lib/model-prices.ts` 신규

`## 단가` 표(모델 id, 입력, 출력, 캐시 읽기, 캐시 쓰기, 확인한 날, 출처). `readModelPrices(file?)` 가 `Map<id, {input, output, cache_read, cache_write}>` 를 낸다. `-` 는 `null` 이다.

### 3. `skills/orch/scripts/core/task-cost.ts` 신규

`tokenCost(tokens, price)` 가 `{value} | {value: null, reason: '단가 없음' | '토큰 기록 없음'}` 를 낸다. 토큰이 `null` 인 항목과 단가 `-` 인 항목은 더하지 않는다. 토큰이 있는데 단가가 비었으면 단가 없음이다.

### 4. `lib/routing-report.ts`, `routing/routing-report.ts` 수정

옛 가격 판독과 상수를 지우고 `readModelPrices` 와 `tokenCost` 를 쓴다.

### 5. 테스트 `skills/orch/tests/model-prices.spec.ts` 신규, `routing-report.spec.ts` 수정

표 판독, 표에 없는 모델이 단가 없음, Codex 캐시 쓰기 `-`, Grok 이름 꼬리 맞춤.

## 검증

```bash
node --test skills/orch/tests/model-prices.spec.ts skills/orch/tests/routing-report.spec.ts skills/orch/tests/lib-model-generation.spec.ts skills/orch/tests/lib-selection.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/model-names.ts` | 신규 |
| `skills/orch/scripts/lib/model-generation.ts` | 수정 |
| `skills/orch/scripts/lib/selection.ts` | 수정 |
| `skills/orch/references/model-prices.md` | 신규 |
| `skills/orch/scripts/lib/model-prices.ts` | 신규 |
| `skills/orch/scripts/core/task-cost.ts` | 신규 |
| `skills/orch/scripts/lib/routing-report.ts` | 수정 |
| `skills/orch/scripts/routing/routing-report.ts` | 수정 |
| `skills/orch/tests/model-prices.spec.ts` | 신규 |
| `skills/orch/tests/routing-report.spec.ts` | 수정 |
