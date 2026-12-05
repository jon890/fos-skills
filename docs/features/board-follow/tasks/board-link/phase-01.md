# Phase 01. 바꾼 파일로 기능 폴더와 단계를 정하는 순수 함수

**Execution profile**: standard

## 목표

머지 PR 하나의 파일 목록과 본문으로 기능 폴더 후보와 끝낸 기능 단계를 정하는 `core/feature-link.ts` 를 만든다.
git 과 gh 를 부르지 않아 표 테스트로 판정 규칙 전체를 확인할 수 있게 한다.

**범위 외**: git, gh 조회와 보드 쓰기(phase 2), 사건 목록(phase 3).

## 컨텍스트

**요구사항**: REQ5, REQ6, REQ7, REQ8

**근거 문서**: `docs/features/board-follow/spec.md`, `docs/features/board-follow/design.md` 의 "다른 세션 PR 연결"

- 기능 단계 파싱과 다음 단계 계산은 `skills/orch/scripts/core/feature-stages.ts` 의 `featureStageOfLine`, `nextFeatureStage`, `featureStageText` 를 쓴다.
- 보드 단계 타입은 `core/board.ts` 의 `BoardStep { number, done, text }` 다.
- 쓰기 명령은 기존 `board.ts feature-advance <id> --pr N --done 1,2 [--add 글] [--final] --status doing|done --if-rev 지문` 이다(`extensions/work-board/bin/board.ts`).

## 의도 메모

- 단계 판정은 파일 이름과 spec.md 의 바뀐 줄 번호만 본다. spec.md 내용 해석은 `## 기술 설계` 제목 위치와 `확인:` 줄 위치만 쓴다.
- `featureMergePlan` 의 다음 줄 계산(`nextFeatureStage`, 같은 줄 중복 확인)을 내부 함수 `advanceLines` 로 빼서 두 계획이 함께 쓴다. `featureMergePlan` 동작은 바꾸지 않는다.
- implementation 차수: 첫 미완료 줄이 `implementation k/n` 이면 그 줄을 끝내고 `nextFeatureStage([그 단계])` 로 다음 줄을 정한다(k<n 이면 k+1/n, 아니면 verify).

## 작업 항목

### 1. `skills/orch/scripts/core/feature-link.ts` 신규

- `featureFolders(input): { folders: string[]; source: 'files' | 'commits' | 'body' | null }`
  - 입력 `{ finalFiles: { status: string; path: string }[]; commitFiles: { status: string; path: string }[]; body: string }`.
  - 최종 변경 파일의 `docs/features/<기능>/...` 와 커밋마다 바꾼 파일의 `docs/features/<기능>/tasks/<계획>/...` 로 폴더 후보를 모은다. 둘 다 없을 때만 본문의 `^기능: docs/features/<기능>/$` 줄을 본다.
  - 폴더 값은 `docs/features/<기능>` (끝 슬래시 없음, 보드 `feature` 칸과 같은 꼴)이다. 중첩 기능 폴더(`docs/features/a/b/spec.md`)는 spec.md 가 있는 가장 깊은 폴더가 아니라 `tasks/` 앞까지, 또는 `spec.md|design.md|technical-design.md` 의 부모로 정한다. 그 밖의 파일은 `docs/features/<첫 칸>` 이다.
- `linkStage(input, folder): { stages: Stage[] }` 의 판정
  - spec: `<folder>/spec.md` 가 추가(A)됐거나 바뀐 줄에 `확인:` 줄이 든다.
  - technical-design: `<folder>/design.md` 나 `technical-design.md` 가 바뀌었거나, spec.md 의 바뀐 줄이 `## 기술 설계` 절 안이다.
  - implementation: 커밋 파일에 `<folder>/tasks/<계획>/` 의 추가가 있고 최종 파일에 그 계획 폴더가 없다, 최종 파일에 `<folder>/tasks/` 아래 삭제(D)가 있다, 또는 source 가 body 다.
  - spec.md 판정 입력은 `specChange?: { added: boolean; changedLines: number[]; text: string }` 로 받는다(부르는 쪽이 git 에서 읽어 준다).
- `linkVerdict({ stages, item, steps }): { kind: 'link'; stage; plan } | { kind: 'hold'; reason: 'ambiguous' | 'stage-mismatch'; stage? } | { kind: 'skip' }`
  - 단계 0개 skip, 2개 이상 hold ambiguous, 첫 미완료 기능 단계(`featureStageOfLine` 이 읽히는 첫 열린 줄)와 이름이 다르면 hold stage-mismatch.
  - link 의 plan 은 `{ done: number[]; add: string | null; status: 'doing' | 'done'; lastStage: boolean }` 이고 `advanceLines` 를 쓴다.
- `featureLinkArgs(id, pr, plan, rev): string[]` 이 `feature-advance` 인자를 만든다(`--auto link:<PR>` 포함).

### 2. `skills/orch/scripts/core/feature-stages.ts` 의 다음 줄 계산 공용화

`advanceLines(steps, covered, stages)` 를 export 하고 `featureMergePlan` 이 이를 쓰게 바꾼다.

### 3. `skills/orch/tests/feature-link.spec.ts` 신규 표 테스트

설계 PR(design.md 추가), 기술 설계 절만 바꾼 spec.md, technical-design.md, 계획을 만들었다 지운 구현 PR, 최종 변경의 계획 삭제, 커밋을 합친 구현 PR(본문 줄 있음, 없음), 스펙과 설계를 함께 바꾼 PR(ambiguous), 계획만 더한 PR(skip), 검증 기록과 README 만 바꾼 PR(skip), 단계 불일치(stage-mismatch), implementation 1/2 → 2/2 와 2/2 → verify 의 더할 줄.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/feature-link.spec.ts skills/orch/tests/feature-stages.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/feature-link.ts` | 신규 |
| `skills/orch/scripts/core/feature-stages.ts` | 수정 (다음 줄 계산 공용화) |
| `skills/orch/tests/feature-link.spec.ts` | 신규 |
