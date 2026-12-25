# orch worker 모델 선택의 실측 근거

어느 일을 어느 모델에 맡길지 정할 때 본 수치와 이유를 모은 기록이다. [스펙](spec.md)과 [모델 표](../../../../skills/orch/scripts/core/model-table.ts)의 근거로 쓴다. 모델 표는 일의 종류마다 맡길 모델을 적은 코드다.

원자료는 여러 세션의 임시 폴더에 있어 사라질 수 있다. 그래서 판단에 쓴 수치만 옮겨 두었다. PR 제목과 업무 번호는 옮기지 않았다.

**각 절의 결정은 그 날짜의 것이다.** 지금 쓰는 모델은 모델 표에 있고 `orch routing models` 로 본다. 새 작업은 표의 후보에서 시작해 [성과에 따른 비율](design.md#배정-비율)로 추첨한다(사용자 결정 2026-12-17). 아래 표의 "지금" 칸은 2026-12-24 의 모델 표와 비교한 것이다.

| 날짜 | 살핀 것 | 그때의 결론 | 지금 |
| --- | --- | --- | --- |
| [11-05](#2026-11-05-사내-저장소-a-의-pr-486건) | Opus 를 `high` 로 띄우면 나은가 | 품질은 비슷하고 시간과 비용이 늘었다 | 다시 잰 기록은 없다. Opus 는 5.6 으로 바뀌었다 |
| [11-09](#2026-11-09-sol-medium-과-opus-medium-비교) | sol `medium` 과 Opus `medium` | 같은 등급으로 본다 | 바뀌었다. Opus 5.6 을 sol `medium` 보다 한 등급 높게 본다 |
| [11-10](#2026-11-10-small-fix-의-haiku-와-sonnet) | 작은 수정을 맡길 모델 | Haiku 와 Sonnet 으로 나눈다 | 바뀌었다. 코드는 sol `low`, 정해진 문구나 설정 한 줄은 Sonnet 5.6 `low` 가 맡는다. Haiku 는 표에서 뺐다 |
| [11-10](#2026-11-10-제공자-자리-짝과-구현-effort) | 제공자끼리의 짝, 구현의 effort | sol 과 Opus 는 `medium` 까지, Sonnet 은 `high` | 구현은 sol `medium` 만 맡는다. 한도에 걸렸을 때의 대체는 한도 표에 모델마다 적는다 |
| [11-10](#2026-11-10-claude-fable-52-실험-전-수치), [11-12](#2026-11-12-fable-52-실험-결과) | Fable 5.2 를 쓸 값어치 | 큰 구조 정리에만 쓴다 | 바뀌었다. 모델 표의 어느 행에도 없고, astra 가 한도에 걸리면 대신한다 |
| [11-10](#2026-11-10-질문이-남은-설계-작업의-sol-후보) | 질문이 남은 설계를 sol 에 맡겨도 되는가 | 후보로 둔다 | 그대로다. 일반 설계와 스펙 인터뷰를 sol 이 맡는다 |
| [11-28](#2026-11-28-공개-자료와-번갈아-띄우기-뒤-실측) | 리뷰를 맡은 Sonnet 의 effort, Opus 와 sol 비교 | 리뷰는 `high` 로 띄운다 | 그대로다. 세대만 Sonnet 5.6 이다 |
| [12-10](#2026-12-10-탐색-구현-행에-grok-을-넣은-실측) | Grok 의 작은 수정과 구현 | 표본이 적은 행은 바꾸지 않는다 | 바뀌었다. Grok 은 두 제공자를 모두 쓸 수 없을 때의 대체로만 쓴다 |
| [12-17](#2026-12-17-grok-의-spec-단계-실측) | Grok 에 맡긴 스펙 쓰기 | 맡기지 않는다 | 그대로다 |
| [12-22](#2026-12-22-claude-56-의-공개-벤치마크) | Claude 5.6 의 공개 수치 | 첫 후보는 바꾸지 않고 한도 대체 하나만 바꾼다 | 그대로다 |

모델 표의 근거 칸이 인용하는 2026-12-16 실측은 이 문서에 없다. 수치는 모델 표에만 있다.

## 이 문서에서 쓰는 말

- **worker 와 코디네이터**: worker 는 orch 가 띄워 일을 맡긴 에이전트 세션이다. 코디네이터는 사용자와 대화하며 일을 나눠 주는 세션이다.
- **지시서**: worker 에게 주는 작업 문서다. 맡길 모델과 고른 이유도 여기 적는다.
- **dispatch**: 일을 맡겨 worker 를 띄운 한 번이다. 같은 일을 다시 띄우면 PR 하나에 dispatch 가 여럿이다.
- **행**: 모델 표의 한 줄이고 일의 종류를 뜻한다. 예를 들어 `small-fix` 는 고칠 곳이 정해진 작은 수정이다.
- **effort**: 모델이 얼마나 오래 생각할지 정하는 설정이다. `low`, `medium`, `high`, `xhigh`, `max` 순으로 높다.
- **모델 계열**: Claude 에는 Fable, Opus, Sonnet, Haiku 가 있다. Codex 에는 astra, sol, terra, luna 가 있다. Grok 은 셋째 제공자다.
- **P1, P2, P3**: 리뷰 지적의 등급이다. P1 과 P2 는 머지를 막고 P3 은 개선 제안이다.
- **준비**: worker 가 PR 을 머지할 수 있다고 `준비됨` 을 알린 것이다. 준비 시간은 띄운 때부터 이때까지다. 2026-11-05 의 표는 `merge_ready` 보고도 준비로 셌다.
- **모델의 등급**: 리뷰와 한도 대체에 쓰는 능력의 구분이다. 모델 표에 2, 3, 4등급이 있고 숫자가 클수록 높다. PR 크기 등급이나 리뷰 지적 등급과는 다르다.
- **AA**: 모델을 독립적으로 측정하는 기관 Artificial Analysis 다.

이 문서에 나오는 행은 다음과 같다. 전체 행은 모델 표에 있다.

| 행 | 일 |
| --- | --- |
| `small-fix` | 고칠 곳이 정해진 작은 코드 수정 |
| `impl-planned` | 계획서가 고칠 곳과 검증 명령을 정한 구현 |
| `impl-explore` | 저장소를 살펴봐야 하는 여러 파일의 구현 |
| `impl-hard` | 여러 모듈에 걸친 큰 구조 정리 같은 어려운 구현 |
| `design` | 일반 기능의 설계, 스펙 인터뷰, 새로 쓰는 문서 |
| `hard-design` | 어려운 디버깅, 계약 설계, 데이터 마이그레이션 |
| `review`, `security-review` | 리뷰와 검증, 공격 경로를 재현하는 보안 리뷰 |

## 2026-11-05 사내 저장소 A 의 PR 486건

Opus 를 `high` 로 띄운 PR 은 `medium` 보다 준비가 늦고 비쌌지만, 결과가 더 낫다는 신호는 없었다.

### 자료와 범위

- **대상**: 사내 저장소 A 에서 worker 가 연 PR 486건이다. 기간은 2026-10-22 부터 11-05 까지다. 한 저장소만 본 표다.
- **출처**: worker 의 터미널을 관리하는 도구 Orca 의 기록(`orchestration.db`)을 읽기만 했다. 여기에 GitHub 의 PR, 리뷰, CI 실행과 Claude, Codex 의 사용량 파일을 PR 마다 연결했다.
- **모델과 effort**: 띄울 때 실제로 적용된 값이다. PR 하나에 dispatch 가 여럿이면 몫을 나눠 셌다.
- **첫 리뷰 P1, P2**: 첫 자동 리뷰(`claude-review`)가 낸 실질 지적의 수다.
- **크기**: 저장소가 정한 PR 크기 등급이다. A 가 가장 작다.
- **비용**: 사용량 파일의 토큰에 [비교 근거](#비교-근거)의 가격을 곱한 추정이다. Claude 의 캐시 쓰기 배수도 추정이다.

### 표 1. 결과 품질과 속도 (표본 20건 이상)

| 모델 effort | PR 수 | 본 코드 줄 중앙 | 준비 중앙/p90(시간) | 머지 중앙(시간) | 첫 리뷰 P1, P2 평균 | P3 평균 | 리뷰 뒤 커밋 평균 |
| --- | --: | --: | --: | --: | --: | --: | --: |
| Opus 5.5 high | 212 | 329 | 1.3 / 7.5 | 2.2 | 0.02 | 0.68 | 3.9 |
| Opus 5.5 medium | 69 | 141 | 0.8 / 1.8 | 1.1 | 0.04 | 0.44 | 2.8 |
| Opus 5.5 기본 | 37 | 289 | 0.6 / 3.1 | 1.6 | 0.03 | 0.74 | 2.5 |
| Sonnet 5.5 high | 51 | 267 | 0.9 / 2.3 | 1.3 | 0.06 | 0.65 | 2.6 |
| Sonnet 5.5 medium | 46 | 84 | 0.3 / 1.2 | 0.7 | 0.04 | 0.57 | 2.6 |
| sol high | 30 | 217 | 0.9 / 2.6 | 2.2 | 0.00 | 1.07 | 5.0 |
| sol medium | 22 | 6 | 0.4 / 1.7 | 1.2 | 0.05 | 0.19 | 2.2 |

### 표 2. 개입, CI, 비용

"escalation" 은 worker 가 스스로 풀지 못한 문제를 코디네이터에게 올린 것이다. "무보고 종료" 는 끝났다는 보고 없이 멈춘 것이다.

| 모델 effort | 질문 평균 | worker escalation 평균 | 무보고 종료 평균 | 사용 한도 걸림(합) | 코디네이터 지시 평균 | CI 실패 평균(실패 PR 비율) | 머지 뒤 되돌림 | 비용 추정 중앙($) | 출력 토큰 중앙(천) |
| --- | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| Opus 5.5 high | 0.90 | 0.07 | 0.33 | 14 | 2.66 | 0.09 (8%) | 0 | 21.15 | 132 |
| Opus 5.5 medium | 0.80 | 0.04 | 0.16 | 2 | 1.27 | 0.10 (9%) | 0 | 10.89 | 68 |
| Opus 5.5 기본 | 0.27 | 0.03 | 0.05 | 0 | 1.92 | 0.05 (5%) | 1 | 20.18 | 97 |
| Sonnet 5.5 high | 0.24 | 0.04 | 0.00 | 0 | 1.40 | 0.21 (9%) | 0 | 3.98 | 49 |
| Sonnet 5.5 medium | 0.20 | 0.04 | 0.04 | 0 | 1.11 | 0.26 (14%) | 0 | 1.57 | 19 |
| sol high | 2.17 | 0.69 | 0.23 | 0 | 3.94 | 0.03 (3%) | 0 | 7.30 | 74 |
| sol medium | 0.64 | 0.36 | 0.05 | 0 | 2.09 | 0.09 (9%) | 0 | 4.13 | 25 |

사용 한도 걸림은 PR 몫으로 나눠 센 값이다. 걸린 PR 은 모두 Opus 였다(`high` 8건, `medium` 1건).

### 표 3. 크기 등급별

칸의 값은 차례로 준비 중앙값, 첫 리뷰 P1 과 P2 의 평균, 리뷰 뒤 커밋 평균, 비용 중앙값이다. n 은 PR 수다.

| 모델 effort | A | B | C |
| --- | --- | --- | --- |
| Opus 5.5 high | n=42: 1.1h, 0.00, 1.7, $9.1 | n=46: 1.0h, 0.02, 2.8, $13.5 | n=123: 1.6h, 0.03, 5.1, $31.8 |
| Opus 5.5 medium | n=25: 0.5h, 0.00, 2.1, $7.4 | n=22: 0.8h, 0.00, 2.3, $10.6 | n=22: 0.7h, 0.14, 4.2, $13.9 |
| Sonnet 5.5 high | n=11: 0.3h, 0.00, 1.9, $3.3 | n=15: 0.7h, 0.07, 2.5, $3.9 | n=25: 1.1h, 0.08, 3.0, $11.6 |
| Sonnet 5.5 medium | n=29: 0.3h, 0.00, 1.4, $1.3 | n=7: 0.3h, 0.29, 2.7, $3.4 | n=10: 0.5h, 0.00, 6.1, $2.2 |
| sol high | n=2: 2.6h, 0.00, 3.0, $5.7 | n=15: 0.8h, 0.00, 3.9, $8.6 | n=13: 0.9h, 0.00, 6.5, $7.3 |
| sol medium | n=11: 0.3h, 0.00, 1.4, $3.9 | n=5: 0.3h, 0.00, 1.8, $5.1 | n=6: 0.5h, 0.20, 4.6, $13.8 |

### 지시서의 선택

같은 기간에 `worker 선택:` 줄을 적은 지시서는 77건이다. Opus `high` 가 64건(83%)으로 가장 많고, 다음은 Sonnet `medium` 8건, Opus `medium` 3건이다. 그때 지침은 Opus 를 `medium` 에서 시작하라고 적고 있었다.

### 읽은 것

- **결과 품질은 차이가 작다.** 첫 리뷰 지적, 리뷰 뒤 커밋, CI 실패, 되돌림을 봤다. 첫 리뷰 P1 과 P2 는 어느 행이든 PR 하나에 0.06 이하다.
- **Opus `high` 는 같은 크기의 `medium` 보다 늦고 비싸다.** 크기 C 에서 준비는 1.6시간 대 0.7시간, 비용은 $31.8 대 $13.9 다. 결과가 나아졌다는 신호는 없다.
- **sol 은 CI 실패가 가장 적지만 질문과 지시가 가장 많다.** `high` 의 질문은 2.17, 코디네이터 지시는 3.94 다. 코디네이터가 정리한 바로는 질문 다수가 실행 전 확인이었고, escalation 다수는 상태 보고로 보냈어야 할 머지 대기 알림이었다.

한계는 저장소 하나, 2주치이고 일을 무작위로 배정하지 않은 것이다. 코디네이터가 어려운 일에 Opus `high` 를 골랐을 수 있어 effort 의 효과만 따로 볼 수 없다. 그래서 스펙에 기록과 비교 절차를 두었다.

## 2026-11-09 sol medium 과 Opus medium 비교

사용자 결정(2026-11-09)으로 `gpt-6.1-sol` `medium` 을 Claude Opus 5.5 `medium` 과 같은 등급으로 본다.

수치는 2026-11-05 의 표 1, 2, 3 과 코디네이터 정리(2026-11-09)에서 옮겼다. 표본과 한계도 그 절과 같다.

| 항목 | sol medium | Opus 5.5 medium | 출처 |
| --- | --: | --: | --- |
| 첫 리뷰 P1, P2 평균(크기 C) | 0.20 | 0.14 | 표 3 과 코디네이터 정리 |
| CI 실패 PR 비율 | 9% | 9% | 표 2 |
| 준비 중앙값(크기별) | 0.3에서 0.5시간 | 0.5에서 0.8시간 | 표 3 과 코디네이터 정리 |
| 비용 중앙값 | $4.1 | $10.9 | 표 2 |
| worker escalation 평균 | 0.36 | 0.04 | 표 2 |
| 코디네이터 지시 평균 | 2.09 | 1.27 | 표 2 |
| 리뷰 뒤 커밋 평균 | 2.2 | 2.8 | 표 1 |

- **fos-skills 의 값**: 2026-11-05 이후 sol `medium` 의 `impl-explore` 14건은 첫 리뷰 P1 0.08, P2 0.42, CI 실패 0.07, 질문 0.07 이었다(코디네이터 정리).
- **리뷰 뒤 커밋**: fos-skills 에서 sol `medium` 은 평균 6.4 였다(코디네이터 정리). 리뷰 지적마다 커밋을 따로 만든 결과다. 위 표의 2.2 는 다른 저장소의 값이다.
- **한계**: 두 모델이 맡은 일의 종류가 다르다. Opus 는 설계 일이 많아 엄밀한 비교가 아니다.

질문이 많다는 이유로 sol 을 뺄 근거도 약해졌다. #404 뒤로 `orch worker ask` 는 질문을 보내고 바로 끝나, 질문이 worker 를 붙잡지 않는다. 그래서 sol 을 막는 조건을 "사용자 결정이나 설계 판단이 남은 일" 로 좁혔다. 이 조건은 다음 날 [없앴다](#2026-11-10-질문이-남은-설계-작업의-sol-후보).

## 2026-11-10 small-fix 의 Haiku 와 Sonnet

사용자 결정(2026-11-10)으로 작은 수정(`small-fix`)을 두 모델로 나눴다.

- **Claude Haiku 5.5**: 분기 논리가 없는 문서, 문구, 설정, 정규식 한 줄을 고치는 일의 첫 후보다.
- **Claude Sonnet 5.5 `medium`**: 분기나 상태를 다루는 작은 수정의 첫 후보다.

수치는 `orch routing report --since 2026-11-05` 가 낸 fos-skills 저장소의 값이다. "-" 는 집계에 값이 없다는 뜻이다.

| 모델 effort | PR 수 | 첫 리뷰 P1 | 첫 리뷰 P2 평균 | CI 실패 | 리뷰 뒤 커밋 | 비용 중앙값 |
| --- | --: | --: | --: | --: | --: | --: |
| Haiku 5.5 기본(medium) | 5 | 0 | 0.6 | 0 | 1 | $0.18 |
| Sonnet 5.5 medium | 3 | - | 0 | 0.67 | - | - |

- **Haiku 는 논리를 고칠 때 버그를 냈다.** 문서와 정규식만 고친 셋(#400, #402, #408)은 첫 리뷰에서 머지를 막는 지적이 없었다. 분기 논리를 고친 둘(#399 의 P2 2건, #407 의 P2 1건)에서는 머지를 막는 버그가 나왔다.
- **Haiku 의 준비 중앙값 4.4시간은 쓰지 않는다.** 2026-11-09 의 PC 부하(load 180)와 전체 테스트 순서를 기다린 시간이 섞였다.
- **Sonnet 의 CI 실패 0.67 은 3건뿐이라** 방향을 정하지 못한다.

한계는 저장소 하나에 표본이 5건과 3건이라 통계적 차이를 말할 수 없고, 일을 무작위로 배정하지 않은 것이다. 첫 후보를 정하는 근거로만 쓰고, 실측이 쌓이면 다시 보기로 했다.

## 2026-11-10 제공자 자리 짝과 구현 effort

사용자 결정(2026-11-10)으로 두 가지를 정했다.

- 제공자마다 주력, 중간, 소형 모델을 짝으로 본다. 한쪽이 사용 한도에 걸렸을 때 대신할 모델을 정하는 데 쓴다.
- 계획을 마친 구현의 effort 는 Opus 와 sol 이 `medium` 까지, Sonnet 은 `high` 를 기본으로 한다.

### 자리 짝

| 자리 | Codex | Claude |
| --- | --- | --- |
| 주력 | `gpt-6.1-sol` | Opus 5.5 |
| 중간 | `gpt-6.1-terra` | Sonnet 5.5 |
| 소형 | `gpt-6-luna` | Haiku 5.5 |

짝이라고 코딩 능력이 같은 것은 아니다. 코딩 점수는 Sonnet, sol, terra 순이다.

| 모델 | AA 코딩 에이전트 지수 v2.0(최상위 effort) | Bito 실측(모두 medium) |
| --- | --: | --: |
| Claude Opus 5.5 | 61.7 | 85% |
| Claude Sonnet 5.5 | 59.3 | 77% |
| `gpt-6.1-sol` | 54.1 | 74% |
| `gpt-6.1-terra` | 48.2(xhigh) | 69% |
| Claude Haiku 5.5 | 37.3 | 76% |
| `gpt-6-luna` | 31.2 | 측정 없음 |

- **AA 지수**: [BenchLM 미러](https://benchlm.ai/benchmarks/aacodingagents)에서 2026-11-09 에 받았다. terra 는 effort 별로 `high` 46.3, `medium` 42.0, `low` 34.9 다.
- **Bito 실측**: [Bito 글](https://bito.ai/blog/gpt-6-1-terra-vs-claude-opus-sonnet-haiku/)(2026-10-28)의 값이고 모두 `medium` 이다. 채점자가 Opus 5.5 라 편향이 있을 수 있다.
- 같은 짝을 쓴 언론(Decrypt, 2026-09-22)이 있으나 근거가 없는 의견이라 수치로 쓰지 않았다.

### 계획을 마친 구현의 effort

**결정은 이렇다.** 계획을 마친 구현(`impl-planned`, `impl-explore`)에서 Opus 5.5 와 sol 은 `medium` 을 넘기지 않는다. 실패하면 effort 를 올리지 않고 모델을 바꾼다. Sonnet 5.5 는 `high` 가 기본이다.

**공식 안내.** [Anthropic effort 문서](https://platform.claude.com/docs/en/build-with-claude/effort)는 Sonnet 5.5 로 요구가 분명한 에이전트 코딩을 할 때 `medium` 에서 시작하고, 어렵거나 긴 일은 `high` 를 쓰라고 한다. 기본값은 Opus 와 Haiku 가 `medium`, Sonnet 이 `high` 다.

**effort 별 점수.** Opus 는 `medium` 에서 점수 대부분을 얻고, Sonnet 은 effort 에 매우 민감하다. Anthropic 이 Claude Code 로 측정한 Terminal-Bench 4.0 값이고 [Harry Smaje 의 정리](https://smaje.net/blog/reasoning-effort)(2026-10-17)에서 옮겼다.

| 모델 | low | medium | high | xhigh | max |
| --- | --: | --: | --: | --: | --: |
| Opus 5.5 | 38.5 | 57.6 | 64.2 | 66.4 | 64.8 |
| Sonnet 5.5 | 20.0 | 28.8 | 43.0 | 61.5 | 70.6 |

**우리 실측.** 근거는 둘이다.

- Opus `high` 는 크기 C 에서 준비 1.6시간, 비용 $31.8 이었고 `medium` 은 0.7시간, $13.9 였다. 두 배 남짓 더 쓰고도 품질이 나아졌다는 신호가 없었다.
- fos-skills 에서 2026-11-05 이후 Sonnet `medium` 의 `impl-explore` 13건은 첫 리뷰 P2 평균이 1.15 였다. 같은 기간 sol `medium` 14건은 0.42 다(코디네이터 정리). Sonnet 을 `high` 로 올리는 근거 가운데 하나이고, 표본이 작아 방향만 본다.

**반대 근거.** [ax0x 실측](https://blog.ax0x.ai/opus-55-medium-vs-high)(2026-09-22)에서 Opus 5.5 의 `medium` 과 `high` 는 숨긴 테스트를 모두 통과했다. 모델을 가린 판정은 `high` 16승, `medium` 7승, 무승부 21이었다(p≈0.09).

- 저자는 이 차이가 유의하지 않고 경향일 뿐이라고 했다. 다만 `high` 가 이긴 쌍 대부분은 테스트가 놓친 실제 버그를 잡은 것이었다.
- 저자의 결론은 사람이 diff 를 보지 않는 무인 에이전트는 `high`, 사람이 보는 짝 작업은 `medium` 이다.
- `high` 는 시간이 약 1.33배, 비용이 약 1.29배 든다.

그래도 `medium` 을 상한으로 둔 이유는 셋이다(추정). worker 뒤에는 독립 리뷰와 CI 가 있다. 위 차이는 통계로 확정되지 않았다. 우리 실측에서 `high` 가 낫다는 신호가 없었다.

**한계.** 같은 계획을 `medium` 과 `high` 로 구현해 비교한 직접 측정은 찾지 못했다. effort 이름은 제공자와 세대마다 뜻이 달라 Opus `medium` 과 sol `medium` 은 같은 양이 아니다([OpenAI 모델 안내](https://learn.chatgpt.com/docs/models)). 저장소 하나이고 표본도 작다.

Sonnet 의 `medium` 과 `high` 는 실측 기록이 쌓이면 다시 보기로 했다. 집계는 `orch routing report` 로 한다.

## 2026-11-10 Claude Fable 5.2 (실험 전 수치)

사용자 결정(2026-11-10)으로 Fable 5.2 를 바로 후보에 넣지 않고 크고 어려운 일 다섯 건에 먼저 써 봤다. 이 절은 그 전에 본 공개 수치이고, 결과는 [다음 절](#2026-11-12-fable-52-실험-결과)이다.

수치는 2026-11-10 에 받았다. 값이 바뀌면 아래 출처에서 다시 확인한다.

**판단은 이렇다.** 몇 시간짜리 큰 작업(FrontierSWE)에서만 뚜렷이 앞선다. 독립 측정의 터미널 작업은 Opus 와 같고, Anthropic 도 일상 작업에는 Opus 5.5 를 권한다. 그래서 큰 일에만 실험했다.

| 측정 | 측정한 곳 | Fable 5.2 | Opus 5.5 |
| --- | --- | --: | --: |
| FrontierSWE v2 | Anthropic | 69.9 | 62.3 |
| FrontierCode 2.0 | Anthropic | 49.1(xhigh) | 45.5 |
| SWE-bench Pro | Anthropic | 93.0 | 89.9 |
| Terminal-Bench 4.0(차이가 오차 안) | Anthropic | 67.6 | 66.4 |
| Terminal-Bench 4.0 | Vals AI(독립) | 65.15 | 65.15 |
| ProgramBench | Vals AI(독립) | 19.0 | 18.5 |
| SWE-bench Multimodal | Vals AI(독립) | 62.3 | 70.2 |
| 지능 지수 v5(max) | AA(독립) | 65 | 59 |

- **모델 id**: `claude-fable-5-2` 이고 2026-11-09 에 공개됐다. `--model fable` 도 5.2 로 뜬다. 2026-11-10 에 코디네이터가 `claude -p --model claude-fable-5-2` 로 응답을 확인했다.
- **가격**: 1M 토큰당 입력 $8, 출력 $40 다. Fable 5.1 은 10 과 50, Opus 5.5 는 4 와 20 이다.
- **작업 한 건(AA, 가장 높은 effort)**: Fable 5.2 는 $26.54 와 46.4분, Opus 5.5 는 약 $10 다. 코딩 에이전트 지수의 작업 한 건은 Opus 5.5 $11.42, sol $1.50 다.
- **지능 지수의 나머지 값**: Fable 5.2 `high` 는 62 이고 출력 토큰이 40% 적다. sol `max` 는 55 다.
- **코딩 에이전트 지수 v2.0**: Opus 5.5 61.7, Fable 5.1 57.6, sol 54.1 이다. Fable 5.2 의 값은 이때 아직 없었다.

출처는 다음과 같다.

- 수치: [llm-stats(Anthropic 수치)](https://llm-stats.com/blog/research/claude-fable-5-2-launch), [Vals AI](https://www.vals.ai/models/anthropic_claude-fable-5-2), [Artificial Analysis](https://artificialanalysis.ai/models/claude-fable-5-2), [Artificial Analysis 발표](https://x.com/ArtificialAnlys/status/2119878995386982508)
- 보도: [The Decoder](https://the-decoder.com/claude-fable-5-2-and-mythos-5-2-cement-anthropics-ai-lead-just-before-its-ipo/), [CNBC](https://www.cnbc.com/2026/11/09/anthropic-claude-fable-5-2-mythos-5-2.html), [Fortune](https://fortune.com/2026/11/09/anthropic-debuts-updated-claude-fable-and-mythos-models-undercutting-price-of-openais-gpt-6-astra-by-up-to-80/)

## 2026-11-12 Fable 5.2 실험 결과

사용자 결정(2026-11-12)으로 Fable 5.2 를 큰 구조 정리에만 후보로 두고, 설계는 Opus 와 sol 에 맡기기로 했다.

다섯 건 모두 `high` 로 띄웠다. 코디네이터가 보드(진행 중인 일을 모아 둔 기록)와 PR 에서 수치를 모았다. 표본이 작아 방향만 본다.

| 실험 | 작업 | 크기 | 띄운 뒤 PR 까지 | 첫 리뷰 차단 |
| --- | --- | --- | --- | --- |
| 1/5 | 상주 루프를 lifecycle 과 틱 단계로 나눔 | 61파일 +4196/−2888 | 약 1시간 25분 | 0(권장 0) |
| 2/5 | 보드 명령 technical-design | 9파일 +942 | 기록 없음 | 2 |
| 3/5 | 보드 자동 진행 technical-design | 10파일 +1284 | 기록 없음 | 3 |
| 4/5 | 스킬 문서 히스토리 정리와 호환 제거 | 71파일 +279/−607 | 기록 없음 | 0(권장 0) |
| 5/5 | 보드 읽기 명령 technical-design | 8파일 +937 | 약 43분 | 2 |

- **구조 정리(1/5, 4/5)는 좋았다.** 크기가 커도 첫 리뷰에서 막는 지적과 권장 지적이 모두 0 이었다.
- **설계(2/5, 3/5, 5/5)는 Opus 와 차이가 없었다.** 막는 지적이 2, 3, 2건이었다. 같은 날 Opus `medium` 이 한 보드 승인 설계(8파일 +781)도 2건이었다.
- **sol 과의 비교**: 같은 날 sol `medium` 이 한 정리와 머지 큐 단계 분리(15~22파일)는 막는 지적 0, 권장 3건과 2건이었다. 이 일은 Fable 이 맡은 것보다 훨씬 작다.
- **비용**: 1/5 에서 Fable 주간 한도의 6% 를 쓴 것만 실측했다. 나머지는 기록이 없다. 가격은 Opus 의 2배다.

## 2026-11-10 질문이 남은 설계 작업의 sol 후보

사용자 결정(2026-11-10)으로 사용자 결정이나 설계 판단이 남은 일에도 sol 을 후보로 둔다.

근거는 코디네이터의 관측이다. `orch worker ask` 가 질문을 보내고 바로 끝나도록 바뀐 뒤(#404), 같은 날 Codex worker 들이 마이그레이션 순서, 검사 조건(gate), 보드 명령을 묻는 판단 질문을 문제없이 보냈다. 질문을 처리한 사례일 뿐이고, 설계 품질이 낫다는 비교 실험은 아니다.

- 주 산출물이 한국어 문서인 스펙 인터뷰는 Claude 가 계속 맡는다. 한국어 표기 검사 hook 이 Claude 에 있기 때문이다.
- `technical-design` 과 `hard-design` 은 Claude Opus 5.5 `medium` 과 sol 을 번갈아 쓰고 실측 기록으로 비교한다.

## 지침에서 옮긴 모델 조사와 제외 근거

예전 모델 선택 지침에 있던 조사 기록을 옮겨 두었다. 가격과 권장 용도는 조사한 때의 값이다.

### 기본 후보에서 뺀 모델

`gpt-6-astra` 는 가격 대비 효과가 낮아 worker 와 하위 에이전트의 기본 후보에 넣지 않았다(사용자 결정 2026-10-30). 가장 어려운 일도 Claude Opus 5.5 나 `gpt-6.1-sol` `high` 까지만 썼다.

그 뒤 바뀌었다. 2026-12-16 부터 astra 의 새 세대가 `hard-design` 과 `impl-hard` 를 맡는다(사용자 결정).

| 모델 | 입력 / 출력 ($/1M 토큰) | 뺀 이유 |
| --- | --- | --- |
| `gpt-6-astra` | 10 / 50 | sol(2 / 10)의 5배다. 공식 설명도 sol 을 "astra 에 가까운 성능을 낮은 가격에" 라고 한다 |
| Claude Fable 5.2 | 8 / 40 | Opus 5.5(4 / 20)의 2배다. 작업 한 건 비용은 2.6배다(AA, 2026-11-10) |

Fable 5.2 는 2026-11-10 에 뺐다가 실험 뒤 후보로 올렸다. 가격 때문에 큰 구조 정리에만 쓰기로 했다(사용자 결정 2026-11-12).

### 비교 근거

공식 자료에서 모은 표다. 2026-10-01 에 처음 조사했고, 행마다 다시 확인한 날은 표 아래에 있다. 지금 쓰는 단가는 모델 표에 있고 `orch routing models --prices` 로 본다.

| 모델 id | 공식 권장 용도 | 공식 effort 시작점 | 입력 / 출력 ($/1M 토큰) | 상대 속도 |
| --- | --- | --- | --- | --- |
| `gpt-6.2-astra` | 가장 어려운 프로젝트, 여러 서비스에 걸친 버그 추적 | 공식 기본값 못 찾음 | 8 / 40 (캐시 입력 0.40) | Fast 약 2배 |
| `gpt-6.2-sol` | 일상 작업, 다단계 에이전트, PR 리뷰 | 공식 기본값 못 찾음 | 2 / 10 (캐시 입력 0.10, 272K 넘는 입력은 4 / 15) | Fast 약 2배 |
| `gpt-6-astra` | 가장 어려운 작업. 복잡한 추론, 코딩, 컴퓨터 사용, 조사, 문서 작성 | 공식 문서에 없음. `codex debug models` 는 `medium` | 10 / 50 | 공식 수치 없음 |
| `gpt-6.1-sol` | 복잡한 코딩, 컴퓨터 사용, 전문 작업 | 공식 문서와 `codex debug models` 모두 `medium` | 2 / 10 | Fast 2배(사용량 증가) |
| `gpt-6.1-terra` | 시각 추론, 정밀한 컴퓨터 사용, 분명하고 자연스러운 글쓰기 | 기본 `medium`. Codex 안내에는 없고 `codex debug models` 는 `low` | 1 / 5 | 공식 수치 없음 |
| `gpt-6-luna` | 집중된 대량 작업, focused coding | `high` | 0.10 / 0.50 | Fast 1.5배 |
| `claude-fable-5-2` | 가장 어려운 기술 과제 | `high`(Anthropic 권장 기본값) | 8 / 40 | Fable 5.1 보다 최대 30% 빠름 |
| `claude-opus-5-5` | 장시간 에이전트 코딩과 지식 작업 | `medium`(기본) | 4 / 20 | Moderate |
| `claude-sonnet-5-5` | 일상 코딩과 에이전트 | 잘 정의된 일은 `medium`, 어렵거나 긴 일은 `high`(기본) | 2 / 10 | Fast |
| `claude-haiku-5-5` | 분류, 추출, 라우팅 같은 대량, 저지연 작업 | `medium`(기본). 짧은 도구 작업은 `low`, 긴 에이전트 작업은 `high` | 0.10 / 0.50 (10만 토큰 넘는 요청은 0.50 / 2.50) | Fastest |

확인한 날과 방법은 다음과 같다.

- `gpt-6.2-astra`, `gpt-6.2-sol`: 2026-11-17 에 나왔고 11-27 에 확인했다. codex-cli 0.171.0 부터 sol 이 카탈로그의 기본 선택이다.
- `gpt-6-astra`, `gpt-6.1-sol`: 2026-10-30 에 공식 문서와 `codex debug models`(codex-cli 0.166.0)로 확인했다.
- `gpt-6.1-terra`: 2026-10-28 에 확인했다.
- Fable 5.2 를 뺀 Claude 행: 2026-10-30 에 claude-api 스킬로 다시 확인했다.
- Fable 5.2: 2026-11-10 공개 자료다. 권장 용도와 속도는 Anthropic 발표, 가격과 비용 배수는 AA 와 Fortune 보도에서 왔다.

그 밖에 판단에 쓴 사실은 다음과 같다.

- **effort 별 코딩 점수**: 이 조사에서 확인하지 못한 점수는 근거에서 뺐다. 제공자 사이의 점수도 직접 비교하지 않았다.
- **effort 별 지연과 비용 배수**: 양쪽 공식 문서에 수치가 없었다(2026-10-12 확인). 설명만 있어 같은 일의 결과로 판단하기로 했다. Haiku 는 effort 를 지정하지 않고 공식 기본값 `medium` 을 썼다.
- **terra**: 중간급 코딩 모델이고 코딩 지수는 [sol 보다 낮다](#자리-짝). OpenAI 는 가장 복잡한 코딩에 sol 과 astra 를 권한다. 범위가 분명한 하위 일에 쓴 [사례](https://github.com/makeitworkcloud/charts/pull/132)가 있다. 한국어 품질의 근거가 없어 한국어 문서에는 쓰지 않았다.

Sonnet 이 맡던 구현을 terra 로 옮길지는 실험 다섯 번을 본 뒤 정하기로 했었다. 2026-12-22 에 terra 를 모델 표에서 빼며 끝났다([모델 선택 스펙](../worker-model-choice/spec.md)의 DECISION6).

출처는 다음과 같다.

- OpenAI: [astra](https://developers.openai.com/api/docs/models/gpt-6-astra), [sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol), [terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra), [luna](https://developers.openai.com/api/docs/models/gpt-6-luna), [Codex 모델](https://learn.chatgpt.com/docs/models)
- Claude: [effort](https://platform.claude.com/docs/en/build-with-claude/effort), [가격](https://platform.claude.com/docs/en/about-claude/pricing), [모델 선택](https://platform.claude.com/docs/en/about-claude/models/choosing-a-model), [모델 비교](https://platform.claude.com/docs/en/about-claude/models/overview)

### 보안 리뷰를 Claude 에 맡기는 이유

2026-10-20 에 인프라 저장소의 PR 리뷰를 Codex worker 에 맡겼다. symlink 덮어쓰기, 토큰 유출 경로, 컨테이너 권한 같은 공격 경로를 재현하는 내용이 OpenAI 의 보안 요청 제한("This content can't be shown")에 걸려 리뷰가 끝나지 않았다. Claude Sonnet 하위 에이전트로 옮기자 끝났다.

구현한 쪽이 Claude 라 다른 제공자의 리뷰가 필요하면 나눠 맡긴다. 공격 재현이 필요 없는 범위만 Codex 가 보고, 나머지는 구현에 관여하지 않은 Claude 에이전트가 본다.

### effort 와 하네스 관측

예전 지침은 높은 effort 가 추가 작업과 비용을 늘릴 수 있다고 설명했다. 다음 관측을 함께 적었다.

- Claude 의 `xhigh` 와 `max` 는 리뷰 라운드와 리뷰용 하위 에이전트를 스스로 돌릴 수 있다.
- `high` 이상에서는 요청하지 않은 변경이나 저장소 관례와 다른 커밋 제목을 낼 수 있다.
- 공통 지시서에 하위 에이전트 리뷰 요청이 없으면 Codex worker 가 검토를 코디네이터에게 넘기는 사례가 있다.
- terra 의 시각 작업 effort 는 아직 실측하지 않았다.

공식 안내는 [OpenAI reasoning](https://developers.openai.com/api/docs/guides/reasoning)과 [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort)다. Codex 에 등록하는 hook 과 그 이유는 [매니페스트 검사](../../../../scripts/repo-checks/plugin-manifest.spec.ts)의 머리 주석에 있다.

## 2026-11-28 공개 자료와 번갈아 띄우기 뒤 실측

사용자 결정(2026-11-28)으로 `review` 와 `security-review` 를 맡는 Claude Sonnet 5.5 를 `medium` 대신 `high` 로 띄운다. 이 절은 그 결정과 [미룬 결정](#결정)의 근거다.

공개 자료는 2026-11-27 에 조회했다. 실측은 같은 종류의 일을 두 제공자의 모델에 번갈아 맡기기 시작한 때(#609, 2026-11-23 머지) 앞뒤의 PR 이다.

### 자료와 범위

- **대상**: 실측 기록(`routing-log.jsonl`)이 있는 저장소 12곳에서 2026-11-20 이후(UTC)에 닫힌 PR 262건이고, 261건이 머지됐다. 11-20~23 이 124건, 11-24 이후가 138건이다. 아래 실측 표는 11-24 이후만 쓴다.
- **모델**: PR 을 연 dispatch 의 모델이다. `--model opus` 처럼 짧은 이름으로 띄운 24건은 정식 id 로 합쳤다. 개입 수는 Orca 의 기록을 읽기 전용으로 셌다.
- **비용**: 토큰에 공식 단가를 곱한 가정 값이다. 이때 `orch routing report` 에는 6.2 세대의 단가가 없어, 분석 스크립트가 아래 가격 표로 따로 계산했다.

크기는 PR 마다 바뀐 줄, 파일 수, 최상위 모듈 수의 백분위를 평균해 셋으로 나눴다.

| 크기 | PR 수 | 줄 중앙 | 파일 중앙 |
| --- | --: | --: | --: |
| 작음 | 87 | 68 | 3 |
| 중간 | 87 | 194 | 9 |
| 큼 | 88 | 652 | 24 |

공개 자료에는 신뢰도를 붙였다. "높음" 은 공식 문서나 독립 기관의 재현할 수 있는 측정이다. "중간" 은 실작업 비교지만 표본이나 실행 환경이 우리와 다른 것이다. "낮음" 은 경험담, 추정, 벤더 자체 주장이다.

### 공개 자료

#### 가격

1M 토큰당 달러다. 2026-11-27 에 [OpenAI 가격](https://developers.openai.com/api/docs/pricing)과 [Claude 가격](https://platform.claude.com/docs/en/about-claude/pricing)에서 조회했고 신뢰도는 모두 높음이다.

| 모델 | 입력 | 캐시 읽기 | 출력 |
| --- | --: | --: | --: |
| `gpt-6.2-astra` | 8 | 0.40 | 40 |
| `gpt-6.2-sol` | 2 | 0.10 | 10 |
| `gpt-6.1-terra` | 1 | 0.05 | 5 |
| `gpt-6-luna` | 0.10 | 0.01 | 0.50 |
| Fable 5.2 | 8 | 0.20 | 40 |
| Opus 5.5 | 4 | 0.20 | 20 |
| Sonnet 5.5 | 2 | 0.10 | 10 |
| Haiku 5.5 | 0.10 | - | 0.50 |

- `gpt-6.2-astra` 는 GPT-6 Astra(10 / 1 / 50)보다 20% 낮다.
- `gpt-6.2-sol` 은 6.1 sol 과 같다. 272K 를 넘는 입력은 4 / 15 이고 Fast 는 약 2배다.

#### 코딩 벤치마크와 실작업 비교

칸은 점수와 작업당(Bito 는 세션당) 비용, 걸린 시간이다. "-" 는 옮겨 적은 값이 없다는 뜻이다.

| 측정 | Fable 5.2 | Opus 5.5 | astra 6.2 | sol 6.2 | Sonnet 5.5 | sol 6.1 |
| --- | --- | --- | --- | --- | --- | --- |
| [FrontierCode 2.0](https://cognition.com/frontiercode)(Cognition) | 50.2%, $17.73 | 47.3%, $12.82 | 44.2%, $5.97 | 43.8%, $1.29 | 42.2%, $19.94 | 39.6% |
| [Terminal-Bench 4.0](https://www.vals.ai/benchmarks/terminal-bench-4)(Vals, 공통 하네스) | 65.15%, $14.56 | 65.15%, $12.04 | 63.13%, $4.69 | 60.61%, $1.13 | 64.14%, $10.75 | 55.05% |
| [AA 코딩 에이전트 지수](https://x.com/ArtificialAnlys/status/2122750637041693183) | 58 | - | 53 | 49 | - | 52 |
| [Agent Duel](https://agentduel.com/leaderboard)(사람 투표, 같은 하네스) | 1069, $3.70, 4.0분 | 1060, $1.64, 3.0분 | 1009, $2.17, 2.6분 | 943, $0.46, 1.7분 | - | - |
| [Bito 실작업](https://bito.ai/blog/gpt-6-2-sol-astra-vs-claude-opus-fable-gpt-6-1-sol/)(종합 점수) | 83.1, $8.13 | 85.0, $5.40 | 77.5, $8.19 | 76.5, $2.22 | 65.7, $1.28 | - |

측정 조건은 다음과 같다. 하네스는 모델을 돌리는 실행 환경이다.

| 측정 | effort | 측정일 | 표본 | 신뢰도 |
| --- | --- | --- | --- | --- |
| FrontierCode 2.0 | Fable `xhigh`, 나머지 `max` | 11-11 재채점 | 132과제 | 높음 |
| Terminal-Bench 4.0 | sol `max` | 11-19 | 미공개 | 높음 |
| AA 코딩 에이전트 지수 | `max` | 11-17 | 미공개 | 하락은 높음, 절대값은 중간 |
| Agent Duel | 미공개 | 11-27 | 미공개 | 중간 |
| Bito 실작업 | Claude `medium`, 6.2 `high` | 11-18 | 어려운 5턴 세션 2종을 4회씩, 8회 | 중간 |

- **Fable 과 Opus 가 맨 위다.** 독립 측정 셋(FrontierCode, Terminal-Bench, Agent Duel)에서 그렇다. 둘의 차이는 오차 안이거나 아주 작다. sol 은 두 모델보다 3~6점 낮고, 작업당 비용은 Opus 의 1/4 에서 1/10 정도다.
- **6.2 sol 이 6.1 보다 나은지는 자료끼리 어긋난다.** AA 지수는 3점 내렸고 "핵심 사실을 빠뜨리는 경향" 이 있다고 했다. FrontierCode 와 Terminal-Bench 는 4~6점 올랐다.
- **Sonnet 은 effort 에 따라 순위가 크게 바뀐다.** Terminal-Bench(`max`)에서는 Opus 와 1점 차인데, Bito(`medium`)에서는 Haiku 보다 낮다.

#### effort 별 품질과 비용

| 측정 | low | medium | high | xhigh | max |
| --- | --- | --- | --- | --- | --- |
| AA 지능 지수, sol 6.2(출력 토큰) | 41(7.2M) | 52(14.6M) | 55(22.7M) | 56 | 57(60.9M) |
| Terminal-Bench 4.0, Sonnet 5.5 | 20.0 | 28.8 | 43.0 | 61.5 | 70.6 |
| Terminal-Bench 4.0, Opus 5.5 | 38.5 | 57.6 | 64.2 | 66.4 | 64.8 |
| CursorBench 4.0, Sonnet 5.5 | - | 39.2 | 47.8 | - | 55.5 |
| AI Coding Daily, Opus 5.5 | 78.19, $0.37 | 83.15, $0.57 | 84.95, $0.83 | - | - |

| 출처 | 측정일 | 표본 | 신뢰도 |
| --- | --- | --- | --- |
| [AA 의 sol effort 별 측정](https://artificialanalysis.ai/models/gpt-6-2-sol) | 11-17 이후 | AA 과제 전체 | 높음 |
| Terminal-Bench 와 CursorBench: [Anthropic 출시 차트](https://www.digitalapplied.com/blog/sonnet-5-5-or-opus-5-5-effort-level-cost-per-task) | 09-28 | 미공개 | 낮음(벤더) |
| [AI Coding Daily](https://aicodingdaily.com/model/opus-5-5)(Claude Code) | 11-13 | 프로젝트 5개 | 중간 |

표에 넣지 못한 자료는 다음과 같다.

- **Bito 의 sol `low` 와 `high`**(위 Bito 글, 11-18, 8회, 신뢰도 중간). 어려운 세션의 점수는 67.3% 에서 75.8% 로 올랐다. 비용은 $1.22 에서 $2.22, 시간은 12.2분에서 29.5분으로 늘었다. 답변당 잘못된 주장은 0.62 에서 0.23 으로 줄었다. `medium` 은 측정하지 않았다.
- **[Claude 공식 effort](https://platform.claude.com/docs/en/build-with-claude/effort)**(11-27 조회, 신뢰도 높음). Claude Code 의 기본 effort 는 네 모델 모두 `medium` 이다. API 기본은 Opus 와 Haiku 가 `medium`, Fable 과 Sonnet 이 `high` 다. Sonnet 은 "명세가 분명한 에이전트 코딩은 medium, 더 어렵거나 긴 작업은 high" 다.
- **[arXiv 2610.34491](https://arxiv.org/abs/2610.34491)**(10-25, 벤치마크 4종, 신뢰도 중간). 높은 effort 는 쉬운 과제를 놓치고 비용이 최대 42배다. 낮게 시작해 실패 뒤 올리는 방식이 늘 가장 높은 effort 를 쓰는 것과 같거나 낫다.
- **Codex 의 기본값**. Codex 와 API 에서 6.2 sol 과 astra 의 공식 기본 effort 는 찾지 못했다. "Codex 카탈로그 기본값 low" 는 2차 출처뿐이라 신뢰도가 낮다. Codex CLI 0.171.0 부터 sol 이 카탈로그의 기본 선택이다([changelog](https://learn.chatgpt.com/docs/changelog)).

Sonnet 의 Terminal-Bench `max` 는 벤더 차트가 70.6, Vals 가 64.14 다. 하네스와 측정한 곳이 달라 절대값은 맞지 않는다. effort 를 올리면 크게 오른다는 방향만 같다.

#### 무인 에이전트 신뢰성

사람이 지켜보지 않을 때 지시를 끝까지 지키는지 본 자료다.

- **[OpenAI 시스템 카드](https://deploymentsafety.openai.com/gpt-6-2-astra-sol)**(11-17, Codex 배포 시뮬레이션 약 17,000과제, 신뢰도 중간에서 높음). 새 세대에서 나빠진 값이 있다. 아래 표에 있다.
- **openai/codex 이슈** [#62195](https://github.com/openai/codex/issues/62195), [#63434](https://github.com/openai/codex/issues/63434) 등(11-09~23, 개인 보고, 신뢰도 낮음). 중간에 최종 응답으로 끝나거나, 승인된 계획의 일부만 하고 계속하라는 요청을 거듭 요구한다. 방향은 시스템 카드와 같다. 11-27 기준 모두 열려 있고, CLI 0.171.0 과 0.172.0 의 changelog 에 고쳤다는 공지가 없다.
- **[Opus 5.5 프롬프트 가이드](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5)**(11-27 조회, 신뢰도 높음). Opus 는 진행 보고를 도구 호출 없는 글로 보내 턴이 끝나고, 무인 루프가 멈춘다. 할 일 목록을 유지하고 남은 항목을 적어 계속 요청하되 2~3회에서 멈추라고 권한다. 빈도 수치는 없다.
- **[LiveNerf](https://enjoy.dev/blog/claude-opus-5-5-nerfed/)**(11-24, 고정 78문항, 신뢰도 중간). Opus 의 품질이 떨어졌다는 주장을 측정했다. 출시 때 0.584, 11-13~22 에 0.617 로 떨어지지 않았다. 긴 세션은 측정하지 않았다.
- **Claude 공식 effort**(위와 같은 문서). Haiku 5.5 `low` 는 긴 에이전트 프롬프트에서 일찍 끝내거나 검사를 건너뛰는 일이 늘어난다.

| 시스템 카드의 항목 | sol 6.2 | sol 6.1 | astra 6.2 | GPT-6 Astra |
| --- | --: | --: | --: | --: |
| 지시 불이행 | 4.66% | 3.21% | 2.87% | - |
| 게으름 | 5.25% | 3.32% | - | - |
| 알고 있는 장애물을 보고에서 빠뜨림 | - | - | 22.28% | 11.09% |

#### Fable 5.2 를 일상 설계와 구현에 쓸 가치

일상 작업에서 Fable 이 Opus 보다 낫다는 근거는 없다. 몇 시간짜리 큰 작업에서만 앞선다. [2026-11-12 실험](#2026-11-12-fable-52-실험-결과)의 판단과 같다.

- **[Bito](https://bito.ai/blog/claude-fable-5-2-vs-opus-5-5-sonnet-haiku/)**(신뢰도 중간). 종합 점수와 세션당 비용은 Fable 83.1%, $8.13 이고 Opus 85.0%, $5.42 다. 가장 어려운 세션에서 답변당 잘못된 주장은 Fable 0.88, Opus 0.20 이다.
- **작은 과제**: [Atomic Agent](https://atomicagent.io/blog/claude-fable-5-2-vs-opus-5-5/)와 [wmedia](https://wmedia.es/en/tips/claude-code-fable-5-2-vs-opus-5-5-benchmark)(신뢰도 중간). 두 모델이 모두 통과해 품질 차이가 없다. 비용은 Fable `medium` 이 Opus `medium` 의 1.8~1.9배다.
- **[FrontierSWE v2](https://www.frontierswe.com/)**(34과제를 5회씩, 20시간 예산). Fable 은 69.9% ±8.6 이고 한 번에 $168.78, 16.5시간이 든다(신뢰도 높음). Opus 는 62.3% 이고 벤더 발표만 있다(신뢰도 중간).
- **[Claude 플랜 안내](https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan)**(신뢰도 높음). Max 와 Ultra 요금제에서 Fable 은 주간 한도의 최대 50% 까지 쓰고, 다른 모델보다 빨리 닳는다.

### 같은 행과 같은 크기 구간의 Opus 와 sol (11-24 이후)

**품질은 어느 한쪽이 낫다고 말할 수 없다. 비용은 `impl-explore` 와 `small-fix` 중간에서 sol 이 더 들었고, 나머지는 비슷하거나 sol 이 조금 낮았다.**

칸은 Opus / sol 이다. Opus 는 `claude-opus-5-5` `medium` 이다. sol 은 6.2 세대를 effort 구분 없이 묶었다. `impl-explore` 와 `design` 은 `medium`, `small-fix` 와 `impl-planned` 은 대부분 `low` 다. 건수가 셋 이하인 칸은 방향만 본다.

| 행 | 크기 | 건수 | 첫 리뷰 P1, P2 평균 | 리뷰 뒤 커밋 평균 | CI 실패 평균 | 출력 토큰 중앙(천) | 비용 가정 중앙($) |
| --- | --- | --: | --: | --: | --: | --: | --: |
| `impl-explore` | 작음 | 7 / 3 | 0.14 / 0.00 | 1.00 / 2.00 | 0.43 / 0.00 | 31 / 121 | 2.96 / 9.84 |
| `impl-explore` | 중간 | 8 / 7 | 0.25 / 0.43 | 1.38 / 3.00 | 0.25 / 0.00 | 40 / 167 | 4.05 / 15.04 |
| `impl-explore` | 큼 | 13 / 16 | 0.67 / 0.25 | 2.50 / 1.38 | 0.23 / 0.25 | 67 / 132 | 7.07 / 9.62 |
| `small-fix` | 작음 | 11 / 8 | 0.00 / 0.00 | 0.78 / 0.29 | 0.00 / 0.12 | 19 / 17 | 1.57 / 1.68 |
| `small-fix` | 중간 | 10 / 9 | 0.20 / 0.22 | 1.80 / 2.44 | 0.10 / 0.22 | 26 / 57 | 2.45 / 6.46 |
| `design` | 작음 | 7 / 6 | 0.00 / 0.17 | 3.43 / 1.83 | 1.00 / 0.67 | 68 / 72 | 7.01 / 5.51 |
| `impl-planned` | 큼 | 4 / 5 | 0.75 / 0.25 | 3.25 / 5.00 | 0.50 / 0.60 | 126 / 134 | 20.16 / 18.02 |

행 전체로 본 값은 아래와 같다. sol 은 행 이름 옆에 적은 effort 다. 위 표는 effort 를 묶어 건수가 다를 수 있다.

| 행(sol effort) | 건수 | 준비 중앙(시간) | CI 실패 평균 | 리뷰 뒤 커밋 평균 | 질문 평균 | 출력 토큰 중앙(천) | 비용 가정 중앙($) |
| --- | --: | --: | --: | --: | --: | --: | --: |
| `impl-explore`(`medium`) | 28 / 26 | 0.58 / 0.51 | 0.29 / 0.15 | 1.78 / 1.88 | 0.43 / 0.58 | 45 / 123 | 4.44 / 9.84 |
| `small-fix`(`low`) | 20 / 19 | 0.24 / 0.45 | 0.05 / 0.16 | 1.11 / 1.50 | 0.05 / 0.53 | 19 / 52 | 1.78 / 5.18 |
| `design`(`medium`) | 14 / 8 | 0.60 / 0.29 | 0.79 / 0.62 | 3.00 / 1.62 | 1.57 / 1.00 | 72 / 94 | 9.15 / 7.36 |
| `impl-planned`(`low`) | 8 / 4 | 0.37 / 0.30 | 0.25 / 0.50 | 2.86 / 5.00 | 0.38 / 0.75 | 77 / 179 | 8.66 / 21.03 |

- **품질**: 첫 리뷰 P1 과 P2, CI 실패, 리뷰 뒤 커밋은 차이가 작고 방향도 구간마다 바뀐다.
- **출력 토큰과 비용**: `impl-explore` 세 구간과 `small-fix` 중간에서 sol 이 2~4배다. `small-fix` 작음, `design` 작음, `impl-planned` 큼은 비슷하거나 sol 이 조금 낮다.
- **크기의 쏠림**: 번갈아 띄운 표시가 남은 81건에서 크기는 한쪽에 크게 몰리지 않았다. `impl-explore` 의 줄 중앙은 Opus 15건이 257, sol 16건이 340 이다. `design` 중간 구간 6건은 모두 Opus 였다.
- **비교하지 못한 행**: `hard-design` 과 `impl-hard` 는 Fable 2건, sol `high` 1건, astra 0건뿐이다. `review` 는 11-24 이후 Sonnet `medium` 3건뿐이라 effort 판단에 쓰지 않는다.

### 비용이 외부 측정과 반대로 나온 이유

외부 측정에서 sol 의 작업당 비용은 Opus 의 1/4 에서 1/10 정도다. Agent Duel 은 $0.46 대 $1.64, Terminal-Bench 는 $1.13 대 $12.04 다. 우리 실측의 `impl-explore` 와 `small-fix` 에서는 sol 이 2~3배 비싸다.

`impl-explore` 의 토큰 중앙값을 나눠 보면 원인은 캐시 읽기다. 앞 턴에서 이미 보낸 글을 다시 읽는 몫을 말한다.

| 모델 | 입력(천) | 출력(천) | 캐시 읽기(천) | 캐시 쓰기(천) |
| --- | --: | --: | --: | --: |
| Opus 5.5 `medium` | 0 | 45 | 11,698 | 187 |
| `gpt-6.2-sol` `medium` | 780 | 123 | 65,951 | - |

sol 은 캐시 읽기 토큰이 Opus 의 약 5.6배이고, sol 비용의 약 70% 가 여기서 나온다. 캐시 읽기 단가는 sol 이 Opus 의 절반이지만 읽는 양이 훨씬 많다.

외부 측정은 짧은 과제 하나를 공통 하네스에서 돌린 값이다. 우리 worker 는 PR 하나에서 긴 지시서 읽기, 저장소 탐색, 리뷰 반영을 한 세션으로 이어 가 턴마다 다시 읽는 글이 쌓인다. Codex 쪽이 왜 더 많이 읽는지는 확인하지 못했다.

Codex 의 토큰 기록은 35건이 낡았거나 없다. 그래서 sol 비용의 표본은 위 표의 건수보다 적다.

### 개입 (11-24 이후)

dispatch 를 돌린 모델마다 센 값이다.

| 모델 | dispatch | 관여 PR | 보고 없이 멈춤(PR 당) | 오류로 멈춤(PR 당) | 완료 보고를 되돌림 |
| --- | --: | --: | --: | --: | --: |
| Opus 5.5 | 107 | 74 | 0.82 | 0.19 | 31 |
| `gpt-6.2-sol` | 99 | 65 | 0.66 | 0.03 | 32 |

- 머지 전에 완료 보고를 되돌린 일은 두 모델 모두 PR 두 건에 한 번꼴이다.
- **외부 자료와 어긋난다.** OpenAI 시스템 카드와 Codex 이슈는 6.2 sol 의 지시 불이행과 이른 종료가 늘었다고 한다. 우리 실측에서 보고 없이 멈춘 횟수는 Opus 가 조금 더 많다. Opus 가이드가 적은 "글로 끝난 턴" 과 같은 모습이다.
- 멈춘 worker 에 남은 일을 다시 보내는 `orch worker continue`(#679, 11-27 머지)는 이때 아직 쓰인 기록이 없었다.

### 결정

**`review` 와 `security-review` 의 Sonnet 5.5 를 `high` 로 띄운다(사용자 결정 2026-11-28).** sol 은 `medium` 그대로다. 근거는 셋이다.

- Anthropic 출시 차트에서 Sonnet 을 `medium` 에서 `high` 로 올리면 Terminal-Bench 는 28.8 에서 43.0, CursorBench 는 39.2 에서 47.8 로 오른다.
- 공식 안내는 "더 어렵거나 긴 작업은 high" 이고 API 기본값도 `high` 다.
- 독립 측정에서 Sonnet 의 순위는 effort 에 따라 Opus 와 1점 차부터 Haiku 아래까지 바뀐다.

우리 실측은 3건이라 근거로 쓰지 않았다.

**측정 도구의 빈틈은 다른 PR 이 고친다(사용자 결정 2026-11-28).** 6.2 단가와 Fable 캐시 배수가 없는 것, 짧은 모델 이름, 첫 리뷰 척도의 변화다.

**`small-fix` 와 `impl-planned` 의 sol `low` 는 미뤘다.** 2026-12-08 실측 보고 뒤에 정하기로 했다. 검토할 근거로 적어 둔 것은 다음과 같다.

- AA 지수는 `low` 41, `medium` 52 다.
- Bito 에서 `low` 를 `high` 로 올리면 잘못된 주장이 0.62 에서 0.23 으로 줄었다.
- 우리 `small-fix` 의 sol `low` 19건은 CI 실패 0.16(Opus 0.05), 질문 0.53(Opus 0.05)이다. 첫 리뷰 P1 과 P2 는 두 모델 모두 0.11 이었다.

지금 모델 표에서는 `impl-planned` 가 sol `medium`, `small-fix` 가 sol `low` 다.

### 한계

- **배정**: 일을 무작위로 배정하지 않았다. 번갈아 띄운 표시는 첫 dispatch 에만 남아, 이어 맡은 dispatch 가 연 48건은 표시가 빠졌다.
- **첫 리뷰의 척도**: 한 저장소는 리뷰 설정이 없어 129건 모두 도구 집계에서 첫 리뷰가 비었다. fos-skills 는 11-24 이후 사람 계정의 표 리뷰에서 Codex 봇의 인라인 배지로 바뀌어 69건 가운데 68건이 비었다. 위 표의 값은 분석 스크립트가 리뷰 봇 댓글에서 직접 셌고, 두 리뷰의 척도가 다르다.
- **준비 시간**: 262건 가운데 104건이 비었다. `small-fix` 작음 구간의 sol 준비 중앙 39.4시간처럼 사람 확인과 머지 대기가 섞인 값도 있다. 그래서 판단에 쓰지 않았다.
- **다시 띄운 비율**: 완료 보고를 되돌리면 새 dispatch 가 생기고, 도구는 품질을 PR 을 연 dispatch 에 붙인다. 11-24 이후 이 비율이 0.45~0.65 로 올라 그 앞과 같은 기준으로 비교하지 못한다.
- **외부 자료**: 하네스, effort, 표본이 서로 다르고 미공개인 곳이 많다. Bito 의 앞선 글은 채점자가 Opus 5.5 였고(2026-11-10 절), 이번 글의 채점자는 확인하지 못했다. 벤더 수치는 신뢰도를 낮음으로 두고 방향만 본다.

## 2026-12-10 탐색 구현 행에 Grok 을 넣은 실측

2026-12-10 에 `orch routing report --since 2026-12-01` 로 저장소 아홉 곳을 집계했다. 아래 숫자는 그날의 값이다.

작은 수정(`small-fix`)은 37건이다. Grok 의 되돌림은 0 이다.

| 지표 | Grok high | Codex low | Opus medium |
| --- | --: | --: | --: |
| CI 실패 평균 | 0.14 | 0.11 | 0.59 |
| 첫 리뷰 P2 평균 | 0.32 | 0.33 | 0.40 |

탐색이 필요한 구현(`impl-explore`)은 13건이다. Grok 의 되돌림은 0 이고, 보고 없이 멈춤 평균은 1.08 이다.

| 지표 | Grok high | Codex medium | Opus medium |
| --- | --: | --: | --: |
| 준비 중앙(시간) | 1.25 | 0.52 | 1.33 |
| CI 실패 평균 | 0.15 | 0.38 | 0.62 |

설계는 4건, 어려운 구현은 1건, 계획 있는 구현은 1건이다. 이 행들은 표본이 적어 후보를 바꾸지 않았다.

## 2026-12-17 Grok 의 spec 단계 실측

사용자와 묻고 답하며 스펙을 쓰는 단계(`design` 행)를 `grok-4.7` `high` 에 한 건 맡겼고 품질이 나빴다. 사용량에 여유가 있어 사용자 요청으로 표의 후보 밖에서 골랐다.

- 한 줄 목표의 결정 표가 38행까지 늘었다. 독립 검토가 찾은 드문 경우까지 사용자 결정으로 올려 질문 라운드가 6번 이상 이어졌다.
- 답을 받은 뒤 같은 메시지를 반복했다. 세부 결정을 권장안으로 정하도록 위임받은 뒤에도 다시 물었다.
- 결정 표가 확정됐다는 말을 리뷰 반영 금지로 해석해, 자동 리뷰 지적을 반영하지 않고 닫았다.

이 표본을 근거로 사용자 인터뷰와 스펙을 쓰는 단계에는 Grok 을 고르지 않기로 했다(사용자 결정 2026-12-17).

## 2026-12-22 Claude 5.6 의 공개 벤치마크

새로 나온 Claude 5.6 을 맡길 [2026-12-22 의 비교](#같은-일-두-모델-비교)를 고른 근거다. 우리 저장소에서 측정한 값이 아니라서 모델 표를 바꾸는 근거로는 쓰지 않는다.

AA 가 측정한 지능 지수(Intelligence Index)다. 코딩 종합 지수는 세 페이지에 없었다.

| 모델 | low | medium | high | xhigh | max | max 의 과제당 비용 | 출처 |
| --- | --: | --: | --: | --: | --: | --: | --- |
| Claude Opus 5.6 | 59 | 59 | 61 | 62 | 65 | $11.56 | <https://artificialanalysis.ai/models/claude-opus-5-6> |
| Claude Sonnet 5.6 | 46 | 49 | 54 | 57 | 59 | $7.89 | <https://artificialanalysis.ai/models/claude-sonnet-5-6> |
| `gpt-6.2-sol` | 36 | 48 | 51 | 52 | 54 | $1.14 | <https://artificialanalysis.ai/models/gpt-6-2-sol> |

아래는 Anthropic 이 [발표 글](https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6)에 스스로 올린 값이다. effort 는 따로 적지 않으면 모델마다 보고된 가장 높은 값이다. FrontierCode 는 Claude 만 `xhigh` 라고 적혀 있다.

| 벤치마크 | Opus 5.6 | Sonnet 5.6 | `gpt-6.3-astra` | `gpt-6.2-sol` |
| --- | --: | --: | --: | --: |
| FrontierCode 2.0 Main | 57.6% | 52.1% | 44.1% | 43.8% |
| Terminal-Bench 4.1 | 73.0% | 67.9% | 67.3% | 61.5% |

`gpt-6.3-astra` `medium` 의 값은 확인하지 않았다.

첫 후보는 바꾸지 않았다. Codex 가 한도에 걸렸을 때 `gpt-6.2-sol` `medium` 을 대신하는 모델만 Opus 5.6 `medium` 에서 Sonnet 5.6 `high` 로 바꿨다. Sonnet 5.6 은 sol `medium` 과 같은 2등급이다(사용자 결정 2026-12-23).

우리 저장소에서 측정한 결과가 아니므로, 끝난 PR 을 다시 풀게 하는 비교가 끝나면 다시 본다.

## 같은 일 두 모델 비교

새 모델이 지금 모델을 대신해도 되는지 우리 일로 확인한 기록을 여기 쌓는다. 같은 지시서를 두 모델에 맡기고 결과를 비교한다. 같은 계열의 새 세대는 비교 없이 바로 쓰므로 대상이 아니다.

절차, 판단 규칙, 비교마다 복사할 표는 [기록 틀](../../../../skills/orch/templates/model-compare-record.md)에 있다. 비교를 시작하면 이 절 아래에 `###` 절을 하나 더하고, 한 건이 끝날 때마다 표에 한 줄을 더한다. 같은 모델과 행의 판단이 이미 있으면 다시 비교하지 않는다.

**아래 일곱 비교는 모두 기록이 비어 있다.** 진행 중인 비교는 5건을 채운 뒤 판단한다.

첫 두 비교는 가장 어려운 설계와 구현에 astra 를 쓸지 보려고 `hard-design` 과 `impl-hard` 를 골랐다. 시작한 2026-11-23 에는 두 행을 Fable 이 맡았다. 한 건도 재기 전에 모델 표가 GPT-6.3 Astra 로 바뀌어, 사용자가 2026-12-25 에 두 비교를 닫았다.

### 2026-11-23 gpt-6.2-astra 대 claude-fable-5-2, 행 hard-design

비교 id: `compare-gpt-6-2-astra-hard-design`. 상태: 중단(2026-12-25)

| 건 | 일 | PR(지금/후보) | 리뷰 P1, P2 | 첫 CI | 리뷰 뒤 고친 커밋 | 막힘, 재시도 | 준비까지 분 | 토큰 비용($) | 숨긴 리뷰 | 머지한 쪽 | 나쁜 건 |
| --: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

판단: 없음. 재기 전에 중단했다.

### 2026-11-23 gpt-6.2-astra 대 claude-fable-5-2, 행 impl-hard

비교 id: `compare-gpt-6-2-astra-impl-hard`. 상태: 중단(2026-12-25)

| 건 | 일 | PR(지금/후보) | 리뷰 P1, P2 | 첫 CI | 리뷰 뒤 고친 커밋 | 막힘, 재시도 | 준비까지 분 | 토큰 비용($) | 숨긴 리뷰 | 머지한 쪽 | 나쁜 건 |
| --: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

판단: 없음. 재기 전에 중단했다.

### 2026-12-22 claude-opus-5-6 대 gpt-6.3-astra, 행 hard-design

비교 id: `compare-hard-design-20261222-1`. 상태: 진행 중

지금: `codex` `gpt-6.3-astra` `medium`. 후보: `claude` `claude-opus-5-6` `high`.

| 건 | 일 | PR(지금/후보) | 리뷰 P1, P2 | 첫 CI | 리뷰 뒤 고친 커밋 | 막힘, 재시도 | 준비까지 분 | 토큰 비용($) | 숨긴 리뷰 | 머지한 쪽 | 나쁜 건 |
| --: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

판단(5건 뒤): 아직 없음.

### 2026-12-22 claude-opus-5-6 대 gpt-6.3-astra, 행 impl-hard

비교 id: `compare-impl-hard-20261222-1`. 상태: 진행 중

지금: `codex` `gpt-6.3-astra` `medium`. 후보: `claude` `claude-opus-5-6` `high`.

| 건 | 일 | PR(지금/후보) | 리뷰 P1, P2 | 첫 CI | 리뷰 뒤 고친 커밋 | 막힘, 재시도 | 준비까지 분 | 토큰 비용($) | 숨긴 리뷰 | 머지한 쪽 | 나쁜 건 |
| --: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

판단(5건 뒤): 아직 없음.

### 2026-12-22 claude-sonnet-5-6 대 gpt-6.2-sol, 행 impl-explore

비교 id: `compare-impl-explore-20261222-1`. 상태: 진행 중

지금: `codex` `gpt-6.2-sol` `medium`. 후보: `claude` `claude-sonnet-5-6` `medium`.

| 건 | 일 | PR(지금/후보) | 리뷰 P1, P2 | 첫 CI | 리뷰 뒤 고친 커밋 | 막힘, 재시도 | 준비까지 분 | 토큰 비용($) | 숨긴 리뷰 | 머지한 쪽 | 나쁜 건 |
| --: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

판단(5건 뒤): 아직 없음.

### 2026-12-22 claude-opus-5-6 대 gpt-6.2-sol, 행 design

비교 id: `compare-design-20261222-1`. 상태: 진행 중

지금: `codex` `gpt-6.2-sol` `medium`. 후보: `claude` `claude-opus-5-6` `low`.

| 건 | 일 | PR(지금/후보) | 리뷰 P1, P2 | 첫 CI | 리뷰 뒤 고친 커밋 | 막힘, 재시도 | 준비까지 분 | 토큰 비용($) | 숨긴 리뷰 | 머지한 쪽 | 나쁜 건 |
| --: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

판단(5건 뒤): 아직 없음.

### 2026-12-22 claude-sonnet-5-6 대 gpt-6.2-sol, 행 small-fix

비교 id: `compare-small-fix-20261222-1`. 상태: 진행 중

지금: `codex` `gpt-6.2-sol` `low`. 후보: `claude` `claude-sonnet-5-6` `low`.

| 건 | 일 | PR(지금/후보) | 리뷰 P1, P2 | 첫 CI | 리뷰 뒤 고친 커밋 | 막힘, 재시도 | 준비까지 분 | 토큰 비용($) | 숨긴 리뷰 | 머지한 쪽 | 나쁜 건 |
| --: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

판단(5건 뒤): 아직 없음.
