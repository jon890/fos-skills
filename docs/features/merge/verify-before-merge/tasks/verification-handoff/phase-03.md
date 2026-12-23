# Phase 03. 검증 기록이 든 인계에 회신이 없으면 알린다

**Execution profile**: standard

## 목표

옛 버전의 상대가 `v2` 메시지를 버리면 코디네이터가 알아채고, 상대를 업데이트한 뒤 다시 보낼 수 있게 한다.

**범위 외**: 직접 넘긴 인계의 자동 재전송.

## 컨텍스트

회신 없음 알림은 `skills/orch/scripts/lib/distribution/distribute.ts` 의 `retrySends` 가 루프가 넘긴 인계에만 낸다. 자동 분배를 끈 저장소에서는 돌지 않는다. `relaySyncTick` 은 분배 설정과 관계없이 돈다.

**요구사항**: REQ13

**근거 문서**: `docs/features/merge/verify-before-merge/design.md` 의 "맥 사이 인계"

## 의도 메모

- `v2` 의 알림은 `relaySyncTick` 만 낸다. `retrySends` 와 함께 내면 같은 인계를 두 번 알린다.
- 루프가 넘긴 인계는 자동 재전송 뒤 30분까지 기다린다. 분배를 꺼 재전송이 없으면 60분에 알린다.
- 사람이 다시 보내면 알림 시각을 지운다. 업데이트하지 않은 채 다시 보낸 경우도 한 번 알린다.

## 작업 항목

### 1. `handoff-records.ts` 에 `sentAt` 과 판단 함수를 두고 `distribute.ts` 가 `HANDOFF-NO-REPLY` 를 낸다

### 2. `distribute-tick-no-reply.spec.ts`

분배를 끈 저장소의 직접 인계, 루프가 넘긴 인계의 한 번만 알림, `v1` 인계는 지금과 같음, 회신이 온 인계는 알리지 않음을 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/distribution
node scripts/run-tests.ts --changed
```

모두 통과한다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/distribution/handoff-records.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/distribute.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/distribute-tick-no-reply.spec.ts` | 신규 |
| `skills/orch/scripts/board/board-handoff.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/verification-handoff.minor.md` | 신규 |
