# Phase 02. 원격 실행기와 heavy-slot 의 원격 분기

**Execution profile**: standard

## 목표

`slot/remote-run.ts` 가 워크트리를 묶어 ssh 로 보내 돌리고 끝 표시로 결과와 원격 실패를 나눈다. heavy-slot 이 원격 대상이면 호스트별 자리를 기다려 보내고, 안 되면 처음 등록 순서로 맥 대기열에 돌아온다.

**범위 외**: doctor(phase 3). 실제 원격 호스트 접속.

## 컨텍스트

**요구사항**: REQ11, REQ13, REQ16, REQ17, REQ18

**근거 문서**: `docs/features/machine-load/design.md` "원격 실행(PR4)", DECISION11, DECISION12. 묶어 보내는 방식은 `skills/machine-cleanup/scripts/remote.ts`.

## 의도 메모

- 끝 표시는 실행마다 만든 난수를 넣어 검사 출력이 흉내 내지 못하게 한다.
- 보내기 직전 설정은 `ORCH_DIR` 를 무시한 기본 루트에서 다시 읽는다. 환경 변수로 호스트를 바꾸는 길을 만들지 않는다(REQ16).
- 되돌림은 처음 잡은 ticket 으로 맥 대기열에 등록해 순서를 지킨다.

## 작업 항목

### 1. `skills/orch/scripts/slot/remote-run.ts`

묶기(`git ls-files -co --exclude-standard -z`), 원격 셸 본문, 실행과 끝 표시 해석, 기록 한 줄.

### 2. `skills/orch/scripts/slot/heavy-slot.ts`

원격 대상 판정, `remote-slot/<별칭>/` 고정 자리 대기열(가장 작은 slots), `when: busy` 분기, 되돌림.

### 3. 테스트 `skills/orch/tests/remote-run.spec.ts`

가짜 ssh 로 결과 코드 전달, 접속 실패 되돌림, 준비 실패 되돌림, 검사 실패는 되돌리지 않음, remote 절 없음이면 ssh 를 부르지 않음, 기다리는 사이 설정이 바뀌면 보내지 않음, 호스트 자리 상한.

## 검증

```bash
node --test skills/orch/tests/remote-run.spec.ts skills/orch/tests/heavy-slot.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/slot/remote-run.ts` | 신규 |
| `skills/orch/scripts/slot/heavy-slot.ts` | 수정 |
| `skills/orch/tests/remote-run.spec.ts` | 신규 |
