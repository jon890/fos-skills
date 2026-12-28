# Phase 02. 원격 기준 커밋의 문서 확인과 구현 단계 본문

**Execution profile**: standard

## 목표

Codex 세션이 시작할 커밋에서 스펙과 기술 설계를 확인하고, 맡은 구현 단계만 하도록 본문을 만든다.

**범위 외**: 실행 결과의 해석과 PR 본문(phase 03).

## 컨텍스트

Claude 경로는 시작용 복사본에서 `featureDocs` 를 다시 부른다. Codex 경로는 복사본 없이 `lib/cloud/dispatch.ts` 의 `ready` 가 받은 시작 커밋을 쓴다. 보드의 단계와 PR 줄은 `lib/cloud/board.ts` 의 `startStage` 가 제공자와 상관없이 연결한다.

**요구사항**: REQ1

**근거 문서**: `docs/features/orch/codex-cloud-launch/spec.md`, `docs/features/orch/codex-cloud-launch/design.md`

## 의도 메모

- Codex 세션은 PR 을 만들지 않으므로 Draft PR 로 남기는 Claude 의 방식을 쓰지 않는다. 스펙과 설계에 없는 결정은 `decision` 답으로 인계한다.
- 고칠 경로 제한은 작은 고침과 같게 둔다.

## 작업 항목

### 1. `lib/cloud/gate.ts`, `lib/cloud/dispatch.ts`

`featureDocs` 에 읽을 커밋을 받는 인자를 더하고, `ready` 의 Codex 분기가 시작 커밋을 넘긴다. 문서나 확인 줄이 없으면 시작하지 않는다.

### 2. `lib/cloud/prompt.ts`

`codexPrompt` 에 구현 단계의 고정 문장과 단계용 공통 규칙을 더한다. 작은 고침의 지시는 바꾸지 않는다.

Codex 는 PR 을 만들지 않으므로 단계용 공통 규칙에서 PR 본문과 Draft 를 말하는 문장을 답의 칸으로 바꾼다. 정할 것이 남으면 `done` 이 아니라 `decision` 으로, 번호가 붙는 마이그레이션이나 ADR 이 필요하면 `stopped` 로 답하게 한다.
`lib/cloud/prompt.spec.ts` 에서 본문에 PR 본문과 Draft 지시가 없는지 확인한다.

### 3. 설계 문서와 변경 이력 조각

`design.md` 의 시작 안내에 구현 단계와 `cloud: only` 를 켜는 법을 더한다.

### 4. 테스트

`lib/cloud/dispatch.spec.ts` 에서 확인 줄이 없는 설계, 시작 커밋에 없는 문서, 두 저장소가 마지막 자리를 함께 잡는 경우를, `lib/cloud/prompt.spec.ts` 에서 단계 본문을, `lib/cloud/board.spec.ts` 나 `dispatch.spec.ts` 에서 단계와 PR 줄 연결을 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/cloud/dispatch.spec.ts skills/orch/scripts/lib/cloud/prompt.spec.ts skills/orch/scripts/lib/cloud/board.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/cloud/gate.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/dispatch.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/prompt.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/dispatch.spec.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/prompt.spec.ts` | 수정 |
| `docs/features/orch/codex-cloud-launch/design.md` | 수정 |
| `skills/orch/changes/codex-cloud-feature.minor.md` | 신규 |
