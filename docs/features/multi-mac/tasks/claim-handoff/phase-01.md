# Phase 01. 맡음 판정과 맡음, 놓음 명령, 보드 표시

**Execution profile**: standard

## 목표

이슈의 맡음, 놓음, 넘김 댓글로 지금 맡은 쪽을 판정하고, 맡음과 놓음 명령과 보드의 맡은 쪽 표시를 만든다.

**범위 외**: worker 시작 전 확인(phase 02), 인계 송수신(phase 03), 이슈 자동 만들기와 붙이기(이슈 추적 기능).

## 컨텍스트

**요구사항**: REQ2

**근거 문서**: `docs/features/multi-mac/spec.md`, `docs/features/multi-mac/design.md` 의 "맡음 판정", `docs/features/issue-tracking/spec.md` 의 "맡음 규칙"

- 머신 정책 판정은 `skills/orch/scripts/lib/multi-mac-policy.ts` 의 `machinePolicyProblems`, `loadMachinePolicy` 가 갖는다. `self` 칸은 선택 칸으로 더한다.
- 보드 칸 목록은 `modules/work-board/item.ts` 의 `FIELDS`, 쓰기는 `extensions/work-board/bin/board.ts` 의 `set`, 창 표시는 `extensions/work-board/hooks/register.js` 의 `chipOf` 근처다.
- gh 호출은 `GH` 환경 변수로 대역 실행 파일을 받을 수 있게 한다.

## 의도 메모

- 라벨은 쓰지 않는다. 스펙이 맡음 댓글로 바꿨다.
- 댓글 작성자의 쓰기 권한은 `author_association` 대신 협업자 권한 API 로 본다.

## 작업 항목

### 1. `skills/orch/scripts/lib/claims.ts`

- 댓글 꼴: `claimMarker`, `parseMarker`.
- 순수 판정 `judgeClaims(comments, canWrite)` 가 맡은 쪽, 넘기는 중, 진 맡음을 낸다.
- GitHub 어댑터(댓글 읽기, 권한, 댓글 달기와 고치기, 담당자)와 맡음, 놓음 흐름 `claimIssue`, `releaseIssue`.
- 표시 글 `claimText`: 맡은 쪽, "넘기는 중", "맡은 쪽 없음".

### 2. 머신 정책 `self` 칸, 보드 칸 `issue`, `claim`, `handoff`

`board.ts set --issue URL --claim 글 --handoff JSON`, `del --if-handoff 번호`. 창은 제목 앞에 맡은 쪽 표시를 그린다.

### 3. `skills/orch/scripts/board/board-claim.ts` 와 명령 등록

`orch board claim <항목> [--check]`, `orch board release <항목>`.

### 4. 테스트 `skills/orch/tests/claims.spec.ts`

판정 사례(맡은 쪽 없음, 처음 맡음, 놓음 뒤, 거의 동시의 두 맡음, 권한 없는 작성자, 넘기는 중, 양보 표시)와 대역 gh 로 맡음 명령(새 맡음, 다시 맡음, 진 맡음의 양보, 보드 표시 불일치 알림)을 본다.

## 검증

```bash
node --test skills/orch/tests/claims.spec.ts skills/orch/tests/multi-mac-policy.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/claims.ts` | 신규 |
| `skills/orch/scripts/lib/multi-mac-policy.ts` | 수정 |
| `skills/orch/scripts/board/board-claim.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `modules/work-board/item.ts` | 수정 |
| `extensions/work-board/bin/board.ts` | 수정 |
| `extensions/work-board/hooks/register.js` | 수정 |
| `skills/orch/tests/claims.spec.ts` | 신규 |
