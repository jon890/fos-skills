# Phase 03. 앞 통과를 이어 쓰는 판정

**Execution profile**: deep

## 목표

설정을 켠 저장소에서 DECISION23 의 네 조건을 판정하고, 끈 저장소의 답은 그대로 둔다.

**범위 외**: 큐가 기준 브랜치를 합치는 일(phase 04). 이 phase 에서는 합쳐야 하는 PR 도 막힌다.

## 컨텍스트

`skills/orch/scripts/lib/verification/commit.ts` 의 `judgeVerifiedCommit` 이 커밋을 판정하고, `lib/pr/merge-readiness.ts` 가 값을 읽어 `core/merge-readiness.ts` 의 조건 표에 넘긴다. core 는 git 과 GitHub 를 부르지 않는다.
판정의 기호(M, V, H, B, R)와 비교 방법은 설계의 "앞 통과를 이어 쓰는 판정" 이 갖는다.

**요구사항**: REQ11

**근거 문서**: `docs/features/merge/verify-before-merge/design.md`, `docs/features/merge/merge-readiness/technical-design.md`

## 의도 메모

- `Facts.verificationCommit` 은 `null`(유효), 글(다시 검증하는 이유), 객체(이어 씀) 셋이다. 앞의 둘을 그대로 두어 기존 테스트의 기대값을 바꾸지 않는다.
- 막던 파일은 겹친 파일(4번)과 섞인 파일(5번)의 합집합이다. 설정을 켜면 4번에 걸려도 5번까지 계산한다. 줄 비교와 합친 HEAD 확인을 모두 이 집합에 한다. 나머지 파일은 경로 집합이 같으면 내용이 검증한 커밋과 같다.
- 패치의 머리는 첫 `@@` 앞까지다. 그 뒤의 `---`, `+++` 로 시작하는 줄은 내용이다(SQL 주석 삭제, `++i` 추가).
- 엄격한 CI 는 `ci` 조건을 바꾸지 않고 `verification` 조건이 본다. `ci` 만 묻는 자리의 답은 그대로다.

## 작업 항목

### 1. 커밋 판정

`CommitTarget` 에 설정(`carry`)을 선택 값으로 더한다. 없으면 지금 코드 경로 그대로다. 있으면 경로, 줄 비교, 합친 HEAD 인지를 차례로 본다.

### 2. 조건 표와 값 읽기

`verification` 조건은 이어 쓸 때 설정의 라벨이 있으면 `labels` 를 읽고, 맞는 라벨이 있으면 다시 검증으로 막는다. 합치기 전이면 `verification-update` 로 막는다. 이어 쓸 때는 `checks` 도 읽어, 실패한 체크가 있거나 리뷰 체크가 아닌 success 가 없으면 다시 검증으로 막는다. 물음에 `mergesBase` 가 있거나 자동 머지의 물음이면 알림으로 바꾼다.

### 3. 이 phase 를 검증하는 `skills/orch/scripts/lib/verification/commit.spec.ts`, `skills/orch/scripts/core/merge-readiness.spec.ts`, `skills/orch/scripts/lib/pr/merge-readiness.spec.ts`

조건을 하나씩 어긴 이력, 모두 맞는 이력, 이름 변경, 옮긴 문서, 먼저 들어온 같은 변경, 검증 뒤 붙은 커밋, 들어왔다가 되돌려진 변경, `--` 로 시작하는 줄, 바이너리, 라벨과 git 읽기 실패, 체크가 없거나 건너뛴 체크와 리뷰 체크만 있는 HEAD 를 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/verification/commit.spec.ts skills/orch/scripts/core/merge-readiness.spec.ts skills/orch/scripts/lib/pr/merge-readiness.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/verification/commit.ts` | 수정 |
| `skills/orch/scripts/lib/verification/commit.spec.ts` | 수정 |
| `skills/orch/scripts/core/merge-readiness.ts` | 수정 |
| `skills/orch/scripts/core/merge-readiness.spec.ts` | 수정 |
| `skills/orch/scripts/lib/pr/merge-readiness.ts` | 수정 |
| `skills/orch/scripts/lib/pr/merge-readiness.spec.ts` | 수정 |
| `docs/features/merge/merge-readiness/technical-design.md` | 수정 |
