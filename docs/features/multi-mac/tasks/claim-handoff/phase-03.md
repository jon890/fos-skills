# Phase 03. 맥 사이 인계

**Execution profile**: standard

## 목표

`orch board handoff <항목> --on <환경>` 으로 인계를 보내고, `orch board handoff --sync` 로 수신 등록, 맡음, 회신, 송신 정리를 이어 간다.

**범위 외**: 자동 보류 해제와 취소 명령(스펙 DECISION14).

## 컨텍스트

**요구사항**: REQ3

**근거 문서**: `docs/features/multi-mac/spec.md` 의 "인계 상태", `docs/features/multi-mac/design.md` 의 "인터페이스와 데이터", "실패와 일관성"

- 상태 파일 잠금은 `skills/orch/scripts/lib/flock.ts` 의 `locked` 를 쓴다.
- 교차 맥 전송은 `orca orchestration send` 의 등록한 상대 호출만 쓴다. 두 맥 경계의 판정을 그대로 받는다.

## 작업 항목

### 1. `skills/orch/scripts/lib/handoff-records.ts`

`.orch/state/handoffs/<번호>.json` 인계 기록, 메시지 본문 꼴(`formatMessage`, `parseMessage`), 요약 검사.

### 2. `skills/orch/scripts/board/board-handoff.ts`

송신(브랜치 확인, 넘김 댓글, 전송, 재시도)과 `--sync`(받은편지함 읽기, 수신 등록, 맡음, 회신, 송신 정리).

### 3. 테스트 `skills/orch/tests/handoff-transfer.spec.ts`

두 임시 저장소, 대역 gh 와 대역 orca 로 전체 흐름, 미커밋 변경, 원격 불일치, 전송 실패 뒤 재시도, 중복 요청, 늦은 회신과 원본 변경을 본다.

## 검증

```bash
node --test skills/orch/tests/handoff-transfer.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/handoff-records.ts` | 신규 |
| `skills/orch/scripts/board/board-handoff.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/tests/handoff-transfer.spec.ts` | 신규 |
| `skills/orch/references/multi-mac.md` | 수정 |
| `skills/orch/references/board.md` | 수정 |
| `docs/data-schema.md` | 수정 |
