# Phase 03. 머지 뒤 재수정 관찰 보강

**Execution profile**: standard

## 목표

기간과 연결 근거를 확인한 원 PR에만 머지 뒤 재수정 관측을 남긴다.

**범위 외**: 재수정 비율, 품질 합격과 화면 표시는 후속 PR에서 적용한다.

## 컨텍스트

**요구사항**: REQ4

**근거 문서**: `docs/features/fair-model-compare/spec.md`, `docs/features/fair-model-compare/design.md`.

`finish-pr.ts`가 머지 PR에 `recordRouting`을 호출한다. 상주 루프의 `sweepRuns`가 적용 모드 정리를 부르고, `cleanup/steps/prepare.ts`가 저장소 범위에서 `sweepRouting`을 실행한다. `sweepRouting`의 브랜치 작업이 없을 때도 추후 관찰 보강이 돌아야 한다.

## 의도 메모

- 관찰 결과는 조회 시각과 함께 저장한다. 관찰 중, 조회 불완전, 관찰 끝과 확인된 빈 목록을 구분한다.
- 저장소별 조회를 한 번 묶고 기존 포트의 실패, 조회 제한을 따른다. PR 건마다 같은 목록을 다시 읽지 않는다.

## 작업 항목

### 1. 원 PR 및 후속 PR의 연결 근거를 읽는다

- `routing-log.ts`에서 머지된 원 PR의 머지 SHA와 `follow_up`을 선택 필드로 쓴다. 새 머지 건의 관찰을 예약하고 원래 SHA가 없는 기존 머지 건은 포트 조회로 채울 수 있게 한다.
- 새 `routing-follow-up.ts`에 관찰 기간과 후보 판정을 둔다. 같은 저장소의 원 머지 시각 이후부터 14일 경계까지 머지한 후속 PR 중 제목, 본문, 되돌림 커밋에 원 PR 번호 또는 원 머지 SHA가 있고 되돌림, 결함 수정 맥락도 확인되는 경우만 연결한다. 단순 교차 링크나 다른 저장소의 같은 번호는 제외한다. PR 번호 목록을 중복 제거해 정렬하며 목록이 여러 건이어도 원 PR의 재수정 여부는 한 번만 관측한다.
- 머지 SHA는 `github().pulls.viewJson`에 `mergeCommit`을 추가해 읽고 저장소 후보 페이지와 필요한 커밋은 `github().repos.rest`의 페이지 읽기를 쓴다. 필요한 시간 구간을 저장소 단위로 합친 뒤 완전히 덮는 페이지와 필요한 커밋 근거를 읽는다. 응답 오류, 한도, 일부 페이지 또는 판정에 필요한 커밋 누락은 `unavailable`로 두고 다시 조회한다. 열린 PR과 머지 없이 닫힌 원 PR에는 관측을 만들지 않는다.

### 2. 상주 수집기에서 결과를 저장한다

- `sweepRouting`의 신규 브랜치 없음 조기 반환과 별도로 기존 머지 레코드의 보강 경로를 실행한다. 기준 시각은 한 배치에서 동일하게 쓰고 14일이 지나기 전은 `observing`, 기간이 끝나고 조회를 다 마친 때만 `complete`로 한다. `complete`의 빈 목록은 확인된 재수정 없음이다. 조회 제한 시 남은 기록을 다음 훑기에 맡긴다.
- 저장은 `routing-log.lock` 안에서 다시 읽고 저장소와 PR 번호가 같은 최신 기록의 머지 SHA와 `follow_up`만 병합한다. 이전 조회가 늦게 끝나도 최신 판정을 되돌리지 않도록 조회 시각과 머지 SHA를 대조한다. 정정 결과는 같은 키에 갱신하며 기존 PR 또는 다른 PR 줄을 추가로 복제하지 않는다.
- 데이터 스키마에 관찰 상태, 시각, 후속 PR 목록과 결측 표현을 추가한다. PR 1 전체 측정 동작을 설명하는 orch 변경 이력 조각을 추가한다.

### 3. 읽기, 갱신의 경계에서 검증한다

`routing-follow-up.spec.ts`, `routing-log.spec.ts`, `cleanup-sweep-routing.spec.ts`에서 고정 시계와 메모리 GitHub 포트로 14일 시작, 종료 경계, 두 후속 PR, 맥락이 없는 링크, 타 저장소, 완전 조회 0, 제한, 실패 후 복구, 신규 브랜치가 없는 정기 보강과 동일 기록의 동시 갱신을 검사한다. 한국어 시나리오 이름을 쓴다.

## 검증

관찰 완료에서만 재수정 여부를 확정하고 같은 원 PR이 한 번만 나타나야 한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/usage/routing-follow-up.spec.ts skills/orch/scripts/lib/usage/routing-log.spec.ts skills/orch/scripts/cleanup/cleanup-sweep-routing.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/usage/routing-follow-up.ts` | 신규 |
| `skills/orch/scripts/lib/usage/routing-follow-up.spec.ts` | 신규 |
| `skills/orch/scripts/lib/usage/routing-log.ts` | 수정 |
| `skills/orch/scripts/lib/usage/routing-log.spec.ts` | 수정 |
| `skills/orch/scripts/cleanup/cleanup-sweep-routing.spec.ts` | 수정 |
| `skills/orch/changes/fair-model-compare-measurement.minor.md` | 신규 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/scripts/loop/steps/launch-queue.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
