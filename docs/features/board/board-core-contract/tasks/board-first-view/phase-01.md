# Phase 01. 첫 본문과 상세 보고서

**Execution profile**: standard

## 목표

두 화면에서 저장한 작업을 먼저 읽고 같은 행을 그린다.

**범위 외**: 후속 활동과 문의, 동기화 요약.

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ3, REQ7, REQ8, REQ9, REQ10, REQ11, REQ12, REQ13

**근거 문서**: `docs/features/board/board-core-contract/spec.md`, `docs/features/board/board-core-contract/design.md`, `docs/features/board/board-core-contract/comparison.md`

## 의도 메모

저장소와 세대가 일치하는 자료만 더한다. 설치와 운영 쓰기는 하지 않는다.

## 작업 항목

### 1. 첫 화면 연결

boardWindow와 panelReader에 저장 조회를 분리한다. workspace.changed로 선택을 갱신한다. register와 Panel은 공통 view에서 상태와 펼침별 행을 받아 그린다. 시안 원본은 버전을 대조해 별도 보기로 연다. 공식 버전을 빌드에 넣고 양쪽 README를 맞춘다.

### 2. 양쪽 진입점 검사 `modules/work-board/view/index.spec.ts`, `extensions/work-board/tests/first-view.spec.ts`

같은 합성 카드로 외부 지연과 권한 상실, 전환, 링크와 보고서, 빈 상태를 비교한다. 첫 본문과 전체 갱신의 시간과 호출 수를 따로 기록한다.

## 검증

```bash
node --test modules/work-board/view/index.spec.ts extensions/work-board/tests/first-view.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `modules/work-board/view/index.ts` | 신규 |
| `modules/work-board/view/index.spec.ts` | 신규 |
| `modules/work-board/selection.ts` | 수정 |
| `modules/work-board/selection.spec.ts` | 수정 |
| `modules/work-board/panel.ts` | 수정 |
| `extensions/work-board/hooks/register.js` | 수정 |
| `extensions/work-board/tests/first-view.spec.ts` | 신규 |
| `extensions/work-board/README.md` | 수정 |
| `extensions/orca-work-board/README.md` | 수정 |
| `extensions/orca-work-board/orca-plugin.json` | 수정 |
| `extensions/orca-work-board/src/panel.tsx` | 수정 |
| `extensions/orca-work-board/src/panel.cases.tsx` | 수정 |
| `extensions/orca-work-board/src/worker.ts` | 수정 |
| `extensions/orca-work-board/src/protocol.ts` | 수정 |
| `scripts/release/build-orca-board.ts` | 수정 |
| `skills/orch/scripts/lib/board-queries/runtime-thread.ts` | 수정 |
| `skills/orch/scripts/lib/board-queries/runtime-panel.ts` | 수정 |
| `skills/orch/scripts/lib/board-queries/runtime-repos.ts` | 수정 |
| `modules/work-board/pulls.ts` | 수정 |
| `modules/work-board/view/report.ts` | 신규 |
| `extensions/orca-work-board/src/workspace.ts` | 신규 |
| `extensions/work-board/changes/board-first-view.minor.md` | 신규 |
| `extensions/work-board/tests/first-view-data.ts` | 신규 |
| `modules/work-board/view/report.spec.ts` | 신규 |
| `extensions/orca-work-board/src/panel.check.ts` | 수정 |
| `extensions/orca-work-board/src/worker.cases.ts` | 수정 |
| `extensions/work-board/bin/github.ts` | 수정 |
| `extensions/work-board/references/behavior.md` | 수정 |
| `extensions/work-board/tests/approvals-pane.test.ts` | 수정 |
| `extensions/work-board/tests/calm-pane.spec.ts` | 수정 |
| `extensions/work-board/tests/look-now.spec.ts` | 수정 |
| `extensions/work-board/tests/pane-harness.ts` | 수정 |
| `extensions/work-board/tests/pane.test.ts` | 수정 |
| `extensions/work-board/tests/pr-rows-pane.test.ts` | 수정 |
| `extensions/work-board/tests/runtime-pane.spec.ts` | 수정 |
| `extensions/work-board/tests/runtime-read.spec.ts` | 수정 |
| `extensions/work-board/tests/wait-causes-pane.spec.ts` | 수정 |
| `extensions/work-board/tests/working-indicator.test.ts` | 수정 |
| `skills/orch/scripts/dashboard/board-data/prs.ts` | 수정 |
| `skills/orch/scripts/lib/board-queries/runtime-panel.spec.ts` | 수정 |
| `skills/orch/scripts/lib/board-queries/runtime-repos.spec.ts` | 수정 |
