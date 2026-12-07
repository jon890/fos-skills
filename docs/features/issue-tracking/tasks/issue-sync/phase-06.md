# Phase 06. 참조 문서와 변경 조각

**Execution profile**: standard

## 목표

코디네이터와 worker 가 읽는 참조 문서에 이슈를 만드는 때, 붙이기, 닫기, 요청의 이슈 줄, 지시서의 `이슈:` 줄, PR 본문 규칙을 적고 변경 조각을 더한다.

**범위 외**: 기능 설계 문서의 내용 변경(구현이 설계와 달라진 곳만 같은 커밋에서 고친다).

## 컨텍스트

**요구사항**: REQ1, REQ4, REQ8(사람과 에이전트가 쓰는 명령과 줄의 안내)

**근거 문서**: `docs/features/issue-tracking/design.md` 의 "다른 기능 문서 변경"

- 참조 문서는 핵심만 짧게 쓴다. 한국어 검사는 `node export-only-skills/korean-check/scripts/check.ts <파일>` 이다.
- 변경 조각 규칙은 `docs/contributing.md` "버전과 변경 이력" 이다. 기능 추가는 `.minor.md`.

## 작업 항목

### 1. 참조 문서

| 문서 | 고칠 것 |
| --- | --- |
| `skills/orch/references/board.md` "이슈와 맡은 쪽" | 이슈를 만드는 때, `orch board issue`, `--attach`, 닫기 |
| `skills/orch/references/multi-mac.md` "맡음과 인계" | 이슈를 연결하는 길이 `orch board issue` 라는 한 줄, 이슈 기능에도 `self` 와 `owner` 가 필요하다는 한 줄 |
| `skills/orch/references/requests.md` | 요청 조회와 답의 이슈 줄 |
| `skills/orch/references/spec-writing.md` "넣을 것" | 머리의 `이슈:` 줄 |
| `skills/implementation/references/step-finish.md` | PR 본문의 `이슈:` 줄과 닫는 낱말 금지 |
| `docs/data-schema.md` | `state/issues.json` 과 요청 기록의 `issue` 칸 |

### 2. 변경 조각

- `skills/orch/changes/issue-tracking.minor.md`
- `skills/implementation/changes/issue-ref.patch.md`

## 검증

```bash
node export-only-skills/korean-check/scripts/check.ts skills/orch/references/board.md skills/orch/references/multi-mac.md skills/orch/references/requests.md skills/orch/references/spec-writing.md skills/implementation/references/step-finish.md docs/data-schema.md
node scripts/run-tests.ts skills/orch/tests/config-docs.spec.ts scripts/tests
claude plugin test .
```

**테스트 예외**: 문서와 변경 조각만 바꾼다. 문서 형식 검사는 위 명령이 본다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/references/board.md` | 수정 |
| `skills/orch/references/multi-mac.md` | 수정 |
| `skills/orch/references/requests.md` | 수정 |
| `skills/orch/references/spec-writing.md` | 수정 |
| `skills/implementation/references/step-finish.md` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/issue-tracking.minor.md` | 신규 |
| `skills/implementation/changes/issue-ref.patch.md` | 신규 |
