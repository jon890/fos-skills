# Phase 01. 출처별 등록 규칙과 담당자 교체 규칙

**Execution profile**: deep

## 목표

등록 출처마다 다른 규칙과 담당자 교체 규칙을 `core/verification.ts` 의 순수 함수로 두고, 기록을 읽고 쓰는 공용 모듈을 만든다. 뒤 phase 의 모든 호출자가 이 모듈만 부른다.

**범위 외**: 호출자 연결(phase 02 부터 05).

## 컨텍스트

`requestEvents` 는 `orch verification request` 의 규칙(대기와 진행이면 묶고, 끝났으면 새 검증)만 안다.
상태는 사건에서만 계산한다(`verificationState`). 사건을 저장할 때는 `lib/verification/store.ts` 의 `registerVerification`, `withVerificationLock` 만 쓴다.
`append` 는 다른 맥에 넘긴 브랜치면 던진다.

**요구사항**: REQ10

**근거 문서**: `docs/features/merge/verify-before-merge/spec.md`, `docs/features/merge/verify-before-merge/design.md` 의 "등록이 새 검증이 되는 조건", "담당자가 바뀌는 경로"

## 의도 메모

- 담당자 교체는 띄우기, 이어하기, 메인 교체, 루프 보충이 같은 규칙을 쓴다: 대기와 진행이면 담당자만 적고, 중단이면 새 검증을 열고, 통과, 실패, 취소면 바꾸지 않는다.
- 끝난 dispatch 에 메시지가 `delivered` 로 전달되면 그 dispatch 는 Orca 에서 계속 끝난 상태다. 담당자 사건에 `ended: true` 를 적어 루프가 dispatch 상태만 보고 중단으로 바꾸지 않게 한다. 선택 칸이라 앞 버전도 읽는다.
- 같은 사건을 두 번 붙이지 않는다. 바꿀 것이 없으면 빈 목록을 돌려준다. 같은 담당자라도 `ended` 가 새로 붙으면 바뀐 것이다.
- 검증 지시서의 중복은 요청 키와, 그 키나 dispatch 가 담당자로 적힌 적이 있는지를 함께 본다. 번호 없는 옛 worker 를 이어하기한 기록은 옛 dispatch 를 키로 갖는다.
- 이미 같은 키가 있으면 GitHub 를 부르기 전에 끝낸다. 잠깐의 장애로 이미 등록한 대기 항목이 실패하지 않게 한다.
- 닫혔거나 머지된 PR 은 막을 머지가 없으므로 등록하지 않고 성공으로 끝낸다. 조회 실패만 오류다.

## 작업 항목

### 1. `core/verification.ts` 의 등록 규칙

`registerEvents(events, pr, input)` 를 더한다. `source` 는 `spec`, `ready`, `verify-spec` 이고 설계 표를 따른다. `spec` 은 같은 PR 의 사건에서, `verify-spec` 은 파일 전체에서 키의 중복을 본다.

### 2. `core/verification.ts` 의 담당자 규칙

`assignEvents(events, pr, input)` 를 더한다. 의도 메모의 규칙을 따른다. 새 검증을 열 때는 앞 요청의 출처, 키, 이유를 이어 쓴다.

### 3. `lib/verification/register.ts`

브랜치의 PR 을 정하고 등록하는 `registerFrom`, 검증 지시서의 대상 브랜치를 찾는 `verifyBranch`, 옛 dispatch 가 담당인 검증을 찾아 담당자를 바꾸는 `moveAssignee` 를 둔다. 등록 실패는 던지고, 담당자 교체 실패는 부르는 쪽이 경고로 낸다.

### 4. `lib/spec/spec-frontmatter.ts` 의 `merge.verification`

빈 글을 거절한다. `kind` 가 `work` 나 `pr` 이 아니면 거절한다. `spec-frontmatter.spec.ts` 에서 확인한다.

### 5. `lib/verification/old-queue.ts`

`orch verification request` 에 있던 옛 큐 경고를 옮겨 자동 등록도 쓰게 한다.

### 6. `core/verification.spec.ts` 와 `lib/verification/register.spec.ts`

설계 "등록이 새 검증이 되는 조건" 표의 칸을 모두 확인한다(출처마다 대기, 진행, 통과, 실패, 중단, 취소). 담당자 규칙도 상태마다 본다.
실패 경로는 깨진 기록과 다른 맥에 넘긴 브랜치다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/core/verification.spec.ts skills/orch/scripts/lib/verification/register.spec.ts
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/verification.ts` | 수정 |
| `skills/orch/scripts/core/verification.spec.ts` | 수정 |
| `skills/orch/scripts/lib/verification/register.ts` | 신규 |
| `skills/orch/scripts/lib/verification/register.spec.ts` | 신규 |
| `skills/orch/scripts/lib/verification/store.ts` | 수정 |
| `skills/orch/scripts/lib/verification/caller.ts` | 수정 |
| `skills/orch/scripts/lib/verification/old-queue.ts` | 신규 |
| `skills/orch/scripts/verification/orch-verification.ts` | 수정 |
| `skills/orch/scripts/lib/spec/spec-frontmatter.ts` | 수정 |
| `skills/orch/scripts/lib/spec/spec-frontmatter.spec.ts` | 수정 |
| `skills/orch/scripts/lib/spec/spec.ts` | 수정 |
| `skills/orch/tests/fixtures/verification-specs.ts` | 신규 |
