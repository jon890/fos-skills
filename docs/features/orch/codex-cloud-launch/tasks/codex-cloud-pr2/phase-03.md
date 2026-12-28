# Phase 03. 실제 실행에서 찾은 가림과 PR 본문

**Execution profile**: standard

## 목표

진단 파일의 가림을 넓히고, 맥이 여는 PR 에 클라우드 답의 설명을 안전하게 담는다.

**범위 외**: 대상 판정과 본문의 실행 조건.

## 컨텍스트

`lib/cloud/codex-run.ts` 가 답을 읽고 가리며, `lib/cloud/codex-pr.ts` 의 `create` 가 PR 을 연다. 기록 형식은 `lib/cloud/cloud-sessions.schema.ts` 다.

**요구사항**: REQ3, REQ4

**근거 문서**: `docs/features/orch/codex-cloud-launch/spec.md`, `docs/features/orch/codex-cloud-launch/design.md`

## 의도 메모

- 답의 글은 기록에 넣기 전에 가린다. PR 본문에는 코드 블록 안의 인용으로만 넣어 닫는 낱말, 언급, 작업 표시, 줄 단위 검사기가 읽지 않게 한다.
- 설명이 없는 완료 답은 인계하지 않고 지시서 제목으로 PR 을 열며, 설명이 없다고 적는다. 업데이트 전에 시작한 작업의 완료를 버리지 않으려는 것이다.

## 작업 항목

### 1. `lib/cloud/codex-run.ts`, 새 `lib/cloud/codex-text.ts`

- 환경 값, 계정 홈, 스레드 식별자를 줄바꿈과 대소문자에 상관없이 가린다.
- 완료 답의 `title`, `summary`, `checks` 를 가리고 길이를 제한해 기록한다. 가리는 것은 환경 값, 계정 홈, 스레드 식별자, 주소(URL, 메일, IP, 홈 경로)다.
- `<!--`, 이슈 번호 표기, `@` 를 무력화한다. 본문의 코드 블록 울타리는 글 안의 가장 긴 백틱 열보다 길게 잡는다.

### 2. `lib/cloud/codex-pr.ts`, `lib/cloud/prompt.ts`, `lib/cloud/cloud-sessions.schema.ts`

답 형식에 세 칸을 더하고 PR 제목과 본문에 쓴다. 보드에 이슈가 연결된 작업은 본문에 `이슈: <주소>` 줄을 넣는다. 없으면 머지 검사가 그 PR 을 막는다.

### 3. 테스트

`lib/cloud/codex-run.spec.ts` 에서 가림을, `lib/cloud/codex-pr.spec.ts` 에서 PR 제목과 본문을, 작업 표시와 닫는 낱말, 백틱, 주소가 든 답으로 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/cloud/codex-run.spec.ts skills/orch/scripts/lib/cloud/codex-pr.spec.ts skills/orch/scripts/lib/cloud/dispatch.spec.ts skills/orch/scripts/lib/cloud/prompt.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/cloud/codex-run.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/codex-text.ts` | 신규 |
| `skills/orch/scripts/lib/cloud/codex-pr.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/prompt.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/cloud-sessions.schema.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/codex-run.spec.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/codex-pr.spec.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
