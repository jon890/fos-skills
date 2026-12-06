# Phase 02. 참고 파일을 만들고 번들이 바뀌면 갱신한다

**Execution profile**: standard

## 목표

`<orch 루트>/config.reference.jsonc` 에 활성 키의 기본값과 설명을 주석과 함께 쓰고, 새 번들로 저장소에서 orch 를 처음 부를 때 갱신한다.

**범위 외**: `orch init` 의 참고 파일 생성(다음 PR).

## 컨텍스트

**요구사항**: REQ2

**근거 문서**: `docs/features/orch-onboarding/design.md` "설정 조회와 참고 파일", "실패와 일관성"

- 경로는 `lib/paths.ts` 의 `NAMES` 에 `reference` 를 더해 정한다. 주 checkout 과 워크트리, `ORCH_DIR` 이 같은 규칙을 따른다.
- 머리 주석에 생성기 표지와 번들 식별(버전과 core 파일의 크기, 수정 시각 지문)을 남긴다. 표지가 같으면 다시 쓰지 않는다.
- 갱신 확인(`lib/config-reference-stamp.ts`)은 zod 를 읽지 않는다. 낡았을 때만 생성기(`scripts/config/config-reference.ts`)를 자식 프로세스로 부른다. 진입점 `bin/orch.ts` 와 상주 루프 시작(`loop/lifecycle.ts`)이 부른다. 도움말과 `--machine` 호출, orch 루트가 없는 저장소에서는 부르지 않는다.
- 생성기는 설정 파일 잠금(`withFileLock`) 안에서 다시 확인하고 `atomicWrite` 로 바꾼다. Git 이 추적하는 파일과 표지 없는 같은 이름 파일은 보존하고 경로를 알린다. 실패하면 이유를 stderr 에 알리고 원래 명령은 계속한다.

## 작업 항목

### 1. lib/config-reference.ts, lib/config-reference-stamp.ts, scripts/config/config-reference.ts

렌더러(`renderReference`), 지문(`referenceStamp`), 갱신(`refreshReference`), 자식 프로세스 호출(`refreshInChild`).

### 2. bin/orch.ts, loop/lifecycle.ts, lib/paths.ts

진입점과 루프 시작에서 갱신 확인을 부른다.

### 3. `skills/orch/tests/config-reference.spec.ts`

최초 생성, 변경 없는 재호출, 번들 지문 변경, 워크트리와 `ORCH_DIR`, 쓰기 실패 뒤 재시도, Git 제외, 사용자 파일 보존을 임시 저장소로 확인한다.

## 검증

```bash
node --test skills/orch/tests/config-reference.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/config-reference.ts` | 신규 |
| `skills/orch/scripts/lib/config-reference-stamp.ts` | 신규 |
| `skills/orch/scripts/config/config-reference.ts` | 신규 |
| `skills/orch/scripts/lib/paths.ts` | 수정 |
| `skills/orch/bin/orch.ts` | 수정 |
| `skills/orch/scripts/loop/lifecycle.ts` | 수정 |
| `skills/orch/tests/config-reference.spec.ts` | 신규 |
