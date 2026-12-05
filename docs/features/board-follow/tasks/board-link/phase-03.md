# Phase 03. 사건 목록의 연결 기록 읽기와 문서

**Execution profile**: standard

## 목표

압축 뒤 사건 목록이 연결 기록의 `pending`, `held` PR 을 머지 사건으로 보이고 `skipped`, `ignored`, `linked` 는 빼게 한다. 구현 PR 본문의 `기능:` 줄 규칙과 보드 문서를 갱신한다.

**범위 외**: 배포 뒤 확인(PR 3).

## 컨텍스트

**요구사항**: REQ5, REQ7, REQ8

**근거 문서**: `docs/features/board-follow/design.md` 의 "압축 뒤 미반영 사건" 표의 연결 기록 행, "문서 변경" 표

- `skills/orch/scripts/lib/board-events.ts` 의 `EventSources` 에 `links?: () => FollowState['prs']` 를 더하고 `unreflectedEvents` 가 `board-follow-state.ts` 의 잠금 없는 읽기로 채운다.

## 의도 메모

- held 의 고칠 명령은 `orch board ignore <id> <PR>`, pending 은 `orch board follow`.
- 사건 시각은 기록의 `mergedAt`.

## 작업 항목

### 1. `lib/board-events.ts` 와 `tests/lib-board-events.spec.ts`

연결 기록 사건 두 종류, 빼는 상태 셋, 같은 PR 이 PR 칸 사건과 겹칠 때 한 줄만.

### 2. 문서

- `skills/implementation/references/step-finish.md`: 계획을 지우는 구현 PR 본문에 `기능: docs/features/<기능>/` 한 줄.
- `skills/orch/references/feature-loop.md`: 그 규칙 링크.
- `skills/orch/references/board.md`: 기능 항목 절에 다른 세션 PR 연결, `orch board follow`, `ignore`, `BOARD-LINK-HOLD`.
- `skills/orch/references/gh-call-budget.md`: 연결의 `gh pr list` 한 번.
- 변경 조각 `skills/orch/changes/board-follow-link.minor.md`, `skills/implementation/changes/feature-line.patch.md`.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/lib-board-events.spec.ts
node export-only-skills/korean-check/scripts/check.ts skills/orch/references/board.md skills/implementation/references/step-finish.md
claude plugin test .
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/board-events.ts` | 수정 |
| `skills/orch/tests/lib-board-events.spec.ts` | 수정 |
| `skills/implementation/references/step-finish.md` | 수정 |
| `skills/orch/references/feature-loop.md` | 수정 |
| `skills/orch/references/board.md` | 수정 |
| `skills/orch/references/gh-call-budget.md` | 수정 |
| `skills/orch/changes/board-follow-link.minor.md` | 신규 |
| `skills/implementation/changes/feature-line.patch.md` | 신규 |
