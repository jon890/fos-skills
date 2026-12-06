# Phase 02. test-speed 스킬 문서와 목록 등록

**Execution profile**: standard

## 목표

느린 파일 목록을 받아 원인을 분류하고 고치는 방법과 확인 기준을 안내하는 `test-speed` 스킬을 만들고 플러그인에 올린다.

**범위 외**: 실제 느린 테스트 개선(보드 일로 따로 한다), CI 구성 변경.

## 컨텍스트

**요구사항**: REQ5, REQ6

**근거 문서**: `docs/features/test-speed/spec.md`, `docs/features/test-speed/design.md` 의 "test-speed 스킬(PR3)"

- 스킬 구조는 `~/.claude/references/skill-structure.md`(목표, 개요 표, 단계 상세)를 따른다.
- 새 스킬 등록은 `docs/contributing.md` 의 "스킬을 더할 때" 와 `skills/refactor` 추가 커밋(ef718d5e)을 따른다. 새 스킬은 조각 대신 `metadata.version: "0.1.0"` 과 CHANGELOG 0.1.0 절로 시작한다.
- 기록은 `orch test-times top [--limit N]` 으로만 읽는다(스펙 사용자 결정). 기록 파일의 꼴은 쓰지 않는다.

## 의도 메모

- 단계는 찾기, 분류, 고치기, 확인 넷이다. 도구별 차이는 references/tools.md 로 내린다.
- 하위 명령 점검은 이 저장소 전용이라 SKILL.md 에는 "fos-skills 저장소면" 조건과 명령 한 줄만 둔다.

## 작업 항목

### 1. `skills/test-speed/SKILL.md`, `README.md`, `CHANGELOG.md`

### 2. `skills/test-speed/references/causes.md`, `checks.md`, `tools.md`

설계 "test-speed 스킬(PR3)" 절을 따른다.

- `causes.md`: 원인 분류 표. 자식 프로세스로 명령 전체 띄우기, 임시 git 저장소 준비 반복, 시간 대기와 폴링, 직렬로 도는 큰 묶음, 무거운 fixture, 외부 도구 호출. 분류마다 알아보는 방법과 고치는 방법(준비 작업 공유, 대역, 판단 함수 꺼내기).
- `checks.md`: 확인 기준. 동작 불변, 빼거나 줄인 확인 항목 목록의 PR 본문 꼴, 하위 명령마다 자식 프로세스 확인 하나, 점검 명령의 알려진 한계.
- `tools.md`: node 실행기, Gradle(`--profile`, JUnit XML), Playwright(JSON, JUnit reporter)에서 파일별 시간을 얻는 법, 기록이 없을 때 직접 재는 법, 도구마다 명령 전체를 띄우는 확인을 직접 세는 법(설계 요구사항 연결 REQ6 줄).

### 3. 등록

`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json` 의 `skills` 배열, 루트 `README.md` 스킬 표, `scripts/runtime-policy.json` 의 `migrated_docs`, `docs/contributing.md` 의 스크립트 표에 점검 명령 한 줄.
팀 저장소 내보내기(`SHARED_SKILLS`)에는 넣지 않는다. 이 저장소의 기록 명령(`orch test-times`)에 기대고, 팀 저장소에서 쓰임이 확인되면 그때 더한다.

## 검증

```bash
node --test scripts/tests/plugin-manifest.spec.ts scripts/tests/check-skill-docs.spec.ts scripts/tests/runtime-policy.spec.ts
node scripts/check-skill-docs.ts test-speed
node scripts/runtime-policy.ts
claude plugin validate . --json
```

**테스트 예외**: 문서만 더하는 phase 라 새 테스트 없이 기존 매니페스트, 문서 형식 검사로 본다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/test-speed/SKILL.md` | 신규 |
| `skills/test-speed/README.md` | 신규 |
| `skills/test-speed/CHANGELOG.md` | 신규 |
| `skills/test-speed/references/causes.md` | 신규 |
| `skills/test-speed/references/checks.md` | 신규 |
| `skills/test-speed/references/tools.md` | 신규 |
| `.claude-plugin/plugin.json` | 수정 |
| `.codex-plugin/plugin.json` | 수정 |
| `README.md` | 수정 |
| `scripts/runtime-policy.json` | 수정 |
| `docs/contributing.md` | 수정 |
