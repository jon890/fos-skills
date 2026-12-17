# 공정한 모델 비교 마지막 PR 인수 검증 계획

## 인수 검증 계획

명령은 저장소 루트에서 실행한다. 표의 명령 묶음은 아래에 있다. 계획을 만들 때 이미 존재하는 대상 테스트 파일과 설정 참고 파일 테스트를 실행해 기준 checkout에서 대상 테스트 16개 파일과 플러그인 테스트 142건이 통과했다. 두 phase를 구현한 뒤 인수 검증을 실행한다. 기존 증거와 새 실행 결과는 따로 기록한다. 기준 checkout은 `f5cbf1c6e4038a21758b2fff77d78f468f2f630d`다.

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ10 | 설계 행에 승인 후보 둘. 합성 후보로 리뷰와 위험 낱말 경계 추가 | A와 B. 난수 0, 0.20 바로 아래와 0.20, 후보 선택 0.50 양쪽을 주입 | 20% 경계에서 기본으로 돌아가고 두 후보 구간의 폭은 같다. 승인과 활성화를 모두 확인한 조합만 선택한다. 직접 지정, 이어 맡기기, 사전 확인에서는 난수 호출이 없다. 작성자 미상의 리뷰는 기본, 같은 제공자와 보안 리뷰 허용 범위 밖 후보는 제외. 결제, 잠금의 기존 한도 대체 Grok 경고 유지 | 임시 저장소와 Orca 스텁 | worker | 없음 | PR 전 |
| REQ11 | 동일 키 요청 둘, 저장 실패, 응답 유실, 설정 변경, Task 재시도, 한도 소진과 옛 이력 | A와 B. 시작 호출 직전에 저장 파일을 읽고 실행 뒤 dispatch와 같은 작업 키로 조인 | 집행 전에 배정 1개, 동시 시작 1회. 거절 뒤 재요청, 복구, 재시도에서 새 추첨 없음. 선택 후보와 대체된 실제 모델, 변경 이유가 각각 조회된다. 옛 기록은 계속 읽히고 기록 실패는 기본 실행으로 이어지며 도전자 실적과 확인된 입력 크기를 만들지 않는다 | 임시 저장소와 Orca 스텁 | worker | 없음 | PR 전 |

### 검증 명령

각 묶음은 종료 코드 0을 기대한다. 아래 테스트의 실패는 해당 요구사항 증거에 남긴다.

A. 설정과 배정

```bash
node scripts/run-tests.ts skills/orch/scripts/core/config-schema.spec.ts skills/orch/scripts/config/config-reference.spec.ts skills/orch/scripts/lib/usage/routing-challengers.spec.ts skills/orch/scripts/lib/launch/work-assignment.spec.ts
```

B. 실행과 종료 기록

```bash
node scripts/run-tests.ts skills/orch/scripts/worker/launch-worker-launch.spec.ts skills/orch/scripts/worker/launch-worker-functions.spec.ts skills/orch/scripts/worker/launch-worker-review.spec.ts skills/orch/scripts/worker/relaunch-worker.spec.ts skills/orch/scripts/loop/steps/launch-queue.spec.ts skills/orch/scripts/lib/usage/routing-log.spec.ts skills/orch/scripts/lib/usage/routing-follow-up.spec.ts
```

C. 비교와 추천

```bash
node scripts/run-tests.ts skills/orch/scripts/core/routing-candidates.spec.ts skills/orch/scripts/core/routing-score.spec.ts skills/orch/scripts/routing/routing-recommend.spec.ts skills/orch/scripts/spec/spec-lint.spec.ts
```

D. 작업 화면

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/usage/dashboard-data.spec.ts skills/orch/scripts/dashboard/orch-dashboard.spec.ts
```

### 통합 사례

1. 임시 저장소에 설계 행의 승인된 두 후보와 기본 후보를 준비한다. 지시서에 할 일 4개와 담당 파일 8개를 두고 난수를 주입해 도전자를 고른다. 계정, Orca 대역으로 해당 후보를 소진 상태로 만들어 다른 후보로 시작한다. 동일 작업의 다음 dispatch도 만든다. 그 사이 지시서의 담당 파일 수와 활성 후보를 바꾼다. 배정, 크기, 키는 고정되고 시도별 실효 설정과 이유가 남아야 한다.
2. 같은 임시 저장소에서 시작 경로가 저장한 파일을 종료 수집 경로가 읽게 한다. GitHub, 토큰, 메시지만 대역으로 주입하고 수집기가 쓴 종료 PR 파일을 사용한다. `recordRouting` 결과에서 최초 입력은 작음, 결과 PR 크기는 별도, 원 질문과 CI 관측값은 읽은 값, PR을 연 실제 모델과 재실행 비용 조각은 실행한 모델에 연결돼야 한다. 선택됐지만 실행되지 않은 모델의 실측에는 이 PR을 더하지 않는다.
3. 같은 종료 기록과 최초 배정 기록을 추천과 카드 조회에 전달한다. 순위 사례에는 미리 마련한 관측만 넣고 대상 작업을 추가하기 전후의 분모를 비교한다. 시작 확인된 작업은 공통 크기 비중에 한 건만 들어간다. 이미 있는 CLI, HTTP, 지시서 검사 대조 사례로 같은 시각과 입력의 순위를 확인한다. `GET /api/tasks/cards`가 돌려준 키로 `GET /api/tasks/log`를 열어 실제 모델, 비용, 관측 수와 입력 및 결과 크기를 대조한다. 진행 중과 종료 상세에서 최초 배정과 실행별 변경 이유가 같은 작업에 붙는지, 선택 필드가 없는 옛 작업도 기존 응답으로 읽히는지 확인한다. 상태 파일의 내용을 조회 전후 비교해 읽기 전용을 확인한다.

## 기능 전체 증거 대조

아래 PR 본문은 기준 증거다. 현재 구현 커밋에서 A~D와 통합 사례를 다시 실행하고, 행마다 테스트 이름, 실제 관측값, 종료 코드, 검증 커밋과 증거 위치를 PR 본문에 남긴다. 자동 리뷰와 CI의 `Tests` 결과도 같은 변경을 대상으로 확인한다.

| 요구사항 | 머지된 증거 또는 이번 PR | 다시 실행하고 관찰할 값 |
| --- | --- | --- |
| REQ1 최초 작업 크기 | [PR 1283](https://github.com/jon890/fos-skills/pull/1283) 검증 `7f4f45810` | A와 통합. 4/8 작음, 4/9 중간, 5/12 중간, 5/13과 6/2 큼. 중복과 참고 경로 제외, 계획과 담당 수 중 큰 값, 재실행 뒤 크기 유지 |
| REQ2 옛 기록 복원 | [PR 1283](https://github.com/jon890/fos-skills/pull/1283) 검증 `7f4f45810` | A, B, C, D. 해시가 맞거나 같은 규칙으로 잰 초기 입력만 사용. 근거 없는 옛 PR은 크기 미기록과 순위 제외. 결과 크기는 상세에 표시 |
| REQ3 품질 관측 | [PR 1283](https://github.com/jon890/fos-skills/pull/1283) 검증 `7f4f45810` | B. 실패 뒤 성공한 CI의 실패 시도, 같은 Task 재실행 여부, 준비 알림과 답을 뺀 원 질문, 같은 제공자, 다른 제공자, 미상. 완전 조회의 빈 결과 0, 부분 조회 미기록 |
| REQ4 머지 뒤 재수정 추적 | [PR 1283](https://github.com/jon890/fos-skills/pull/1283) 검증 `7f4f45810` | B. 같은 저장소에서 14일 안의 명시적 수정, 되돌림 연결, 후속 둘이어도 원 PR 한 건. 관찰 중, 조회 실패는 분모 밖. 늦은 조회가 새 증거를 덮지 않음 |
| REQ5 공통 크기 비중 | [PR 1287](https://github.com/jon890/fos-skills/pull/1287) 검증 `c2c882a0a` | C와 통합. 최근 4주 등록 저장소의 고유한 첫 시작에서 60/30/10 공통 비중. 기본과 승인 도전자는 순위 가능하며 과거 후보는 실측만 표시 |
| REQ6 품질 기준과 관측 수 | [PR 1287](https://github.com/jon890/fos-skills/pull/1287) 검증 `c2c882a0a` | C. 지표별 4건 보류와 5건 판정, CI 0.5, 재실행 30%, 재수정 20%, 질문 2회 또는 설계 4회 경계. 초과와 미기록 사유 표시. 리뷰 수는 참고 |
| REQ7 비용, 시간 순위 | [PR 1287](https://github.com/jon890/fos-skills/pull/1287) 검증 `c2c882a0a` | C와 통합. 닫힌 PR, 재실행 비용 포함 12달러를 비용을 아는 머지 4건으로 나눠 3달러. 비용 5관측, 105% 경계, 0 비용 묶음, 대기를 뺀 머지 시간과 시간 부족 시 비용 순서. 한도 상태를 바꿔도 같은 입력의 순위 유지 |
| REQ8 판단 보류와 소비 경로 | [PR 1287](https://github.com/jon890/fos-skills/pull/1287) 검증 `c2c882a0a` | C와 D. 양의 구간에 자료가 부족하면 종합 보류 및 계산된 칸 유지. 순위나 공통 비중이 없으면 추천 비움. CLI, 추천 탭, 지시서 검사에서 공통 근거 확인 |
| REQ9 모델 카드 작업 탭 | [PR 1291](https://github.com/jon890/fos-skills/pull/1291) 검증 `890ffd271bdd8f1b28136688973c72f947d62865` | D와 통합. 저장소, 기간, 종류 필터, 작업 제목, 비용, 더 보기, 카드 아래 진행 작업, 실측과 관측 수, 표본 부족, 미기록, 관찰 중과 0 구분. 결과 크기와 리뷰 관계 상세 및 조회 전후 상태 내용 동일. 화면 치수 증거는 PR 1291에 보존 |
| REQ10 도전자 추첨 | 이번 PR | A, B와 인수 표. 승인, 제약, 난수 경계와 신규 요청의 출처를 함께 확인 |
| REQ11 선택과 실행 추적 | 이번 PR | A, B, D와 통합. 경쟁, 복구, 대체에서 동일 배정과 dispatch별 실제 모델, 변경 이유 확인 |

## 구현 인계와 마감

- 인계받은 폴더를 `node skills/plan/scripts/plan_copy.ts "$HANDOFF_PLAN" docs/features/fair-model-compare/tasks/fair-model-compare-pr4`로 가져온다. 루트에서 `npm ci --ignore-scripts`를 실행한다.
- phase 결과를 각각 확인한 뒤 `node scripts/run-tests.ts --changed --list`, `node scripts/run-tests.ts --changed`, `claude plugin test .`와 저장소의 타입, 린트, 포맷 검사를 실행한다. 전체 선택으로 나오는 경우에만 대상 파일과 구조 검사를 직접 지정하고 `node scripts/run-tests.ts --tsc-only`를 실행한다. 전체 회귀는 CI의 `Tests`에서 확인한다.
- PR 전 인수 검증과 문서 대조를 끝낸다. 검증 결과, 증거 위치, 실제 커밋, 독립 검토 결과와 남은 배포 검증을 PR 본문에 보존한다. 공통화 후보를 점검하고 이번 계획 폴더만 제거한다. `node skills/plan/scripts/plan_folders.ts --base origin/main`으로 확인한다.
- 실제 운영 저장소에서 설정을 활성화하는 일에는 별도 허락이 필요하다. 운영 확인을 후속으로 맡기면 배포 버전과 승인 설정을 확인한 뒤 기존 실행 기록을 읽어 배정과 실행 모델을 대조한다. 운영 확인이 요구된다면 결과가 나올 때까지 기능 완료를 보류한다.
