# 공정한 모델 비교 PR 1 인수 검증

## 인수 검증 계획

저장소 루트에서 실행한다. 각 명령은 구현 후 한국어 시나리오 이름과 종료 코드 0을 내야 하며, 아래 기대값은 해당 시나리오에서 실제 기록과 부수 효과를 단언한다. 가짜 응답과 임시 상태 파일을 사용한다.

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 할 일과 파일 수가 경계에 있는 지시서, 중복, 참고 링크, 담당 디렉터리가 섞인 입력, 더 많은 변경을 선언한 연결 계획 | `node scripts/run-tests.ts skills/orch/scripts/lib/launch/work-assignment.spec.ts`로 산정 | (4,8)은 작음, (4,9)와 (5,12)는 중간, (5,13)과 (6,2)는 큼. 중복과 참고 링크는 빠지고 계획의 확인된 변경 파일 수가 더 크면 그 수를 사용. 디렉터리를 덮는 계획의 근거가 없으면 미기록 | 고정 시각과 임시 상태 파일 | worker | 없음(phase 01 구현 적용) | PR 전 |
| REQ1 | 첫 실행 성공과 지시서 수정 뒤 재시도, 이어 맡기기, 첫 요청 겹침과 중단, 스냅샷 쓰기 실패 | `node scripts/run-tests.ts skills/orch/scripts/worker/launch-worker-launch.spec.ts skills/orch/scripts/lib/launch/work-assignment.spec.ts`로 시작 호출과 상태를 대조 | 최초 입력과 키는 Orca 스텁 시작 전에 저장되며 성공한 시작만 최초 시작 시각을 확정. 수정, 재시도, 이어 맡기기에서도 원본과 키가 같음. 겹친 요청은 이중 시작을 만들지 않음. 중단 뒤 시작을 발견하면 재사용하고 확인 불가 상태와 저장 실패는 확정 크기로 노출되지 않음 | 가짜 Orca CLI 응답, 고정 시각과 임시 폴더 | worker | 없음(phase 01 구현 적용) | PR 전 |
| REQ2 | 첫 실행에 묶인 불변 원문 또는 규칙 버전이 남은 기록, 수정된 사본이나 옛 카운트만 있는 PR, 같은 브랜치의 별도 PR | `node scripts/run-tests.ts skills/orch/scripts/lib/usage/routing-log.spec.ts`로 종료 기록 재조회 | 불변 원문과 의미가 동일한 초기 카운트는 확인한 값으로 분류. 버전이 다른 사본과 근거 없는 옛 카운트는 사유와 함께 크기 미기록이며 결과 크기는 별도 보존. 별개 작업의 크기는 섞이지 않고 같은 저장소, PR은 한 건 | 격리 JSONL과 가짜 PR 조회 | worker | 없음(phase 02 구현 적용) | PR 전 |
| REQ3 | CI 실패 후 성공, 완전 조회 0, 부분 조회 실패, 완전, 불완전 실행 계보, 중복 원 질문과 답글, 준비 알림, 리뷰 제공자 동일, 다름, 미상 | `node scripts/run-tests.ts skills/orch/scripts/lib/usage/routing-log.spec.ts`로 종료 기록의 관측 필드 대조 | 실패한 시도만 1, 확인된 빈 조회는 0, 불완전 조회는 미기록. 확인한 한 실행은 false, 두 실행은 true. 원 질문은 한 번만 세고 조회 범위를 증명하지 못하면 미기록. 리뷰 출처별 지적을 보존하고 제공자 비교는 각각 same, different, unknown | 메모리 GitHub 포트와 메시지 테스트 대역 | worker | 없음(phase 02 구현 적용) | PR 전 |
| REQ4 | 같은 저장소의 후속 수정 두 건, 경계 전후, 단순 링크, 다른 저장소, 관찰 중, 조회 실패, 완료 빈 목록, 미머지 종료 | `node scripts/run-tests.ts skills/orch/scripts/lib/usage/routing-follow-up.spec.ts skills/orch/scripts/lib/usage/routing-log.spec.ts skills/orch/scripts/cleanup/cleanup-sweep-routing.spec.ts`로 시간 경과와 정리 경로 재현 | 기간 안에 머지한 명시 수정만 목록에 남고 원 PR은 한 건으로 해석. observing과 unavailable은 미관측, complete의 빈 목록만 관측 0. 미머지 종료는 관측 없음. 새 브랜치 없이 재조회해도 보강되고 최신 기록의 다른 필드는 보존 | 고정 시각, 임시 기록, 메모리 GitHub 포트 | worker | 없음(phase 03 구현 적용) | PR 전 |

## 저장소 검사

```bash
node scripts/run-tests.ts --changed --list
node scripts/run-tests.ts --changed
node scripts/run-tests.ts --tsc-only
claude plugin test .
node export-only-skills/korean-check/scripts/check.ts docs/data-schema.md
```

워크트리 의존이 없다면 시작할 때 `npm ci --ignore-scripts`를 실행한다. 전체 회귀는 PR의 CI Tests에서 확인한다.
