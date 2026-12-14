# Phase 01. check-drift 가 키 정의 표를 읽고 옛 키 목록과 section 을 지운다

**Execution profile**: standard

## 목표

`docs-refresh` 의 `check-drift.ts` 가 절별 `<절>_KEYS` 대신 키 정의 표(`CONFIG_KEYS`)를 읽게 하고, 그 뒤 쓸모가 없어진 절별 `*_KEYS` 이름과 `section` 을 지운다.

**범위 외**: 표본 테스트(`config-schema-readers.spec.ts`) 행 정리와 설정 명령 설계 문서 고침은 phase 2 가 맡는다.

## 컨텍스트

**요구사항**: REQ1, REQ6

**근거 문서**: `docs/features/config-zone/spec.md`, `docs/features/config-zone/design.md` 의 "실패와 일관성" "다른 도구가 읽는 키 목록" 과 "PR 나눔" 6.

- 모든 절이 `core/config-keys.ts` 의 `CONFIG_KEYS` 에 있다. `core/config.ts` 의 `HOOKS_KEYS` 등은 `Object.keys(<표>)` 로 만든 이름이고 이제 테스트와 다시 내보내기만 쓴다.
- `section` 은 `lib/config.ts` 가 다시 내보내고 `tests/lib-config.spec.ts` 만 부른다. 같은 검사는 `core/config-zone.ts` 의 `readFrom` 이 한다.
- `check-drift.ts` 의 `schemaKeys` 는 `SECTIONS` 를 돌며 `<절>_KEYS` 를 찾고, 없으면 그 절을 조용히 건너뛴다. queue 만 `QUEUE_SCHEMA_KEYS` 를 쓴다.

## 의도 메모

- queue 의 문서 몫 목록(`QUEUE_LOOP_KEYS`, `QUEUE_GATE_KEYS`, `QUEUE_READINESS_KEYS`, `QUEUE_SCHEMA_KEYS`)은 아는 키 목록이 아니라 어느 문서가 키를 갖는지 나눈 목록이라 남긴다.
- `FINISH_KEYS`, `CLEANUP_KEYS` 는 명령 옵션 표와 짝을 맞추는 이름이고 check-drift 가 읽지 않으므로 남긴다.
- `section` 을 다른 이름으로 옮기지 않고 지운다. 같은 일을 `readFrom`, `rawSection` 이 한다.

## 작업 항목

### 1. `.claude/skills/docs-refresh/scripts/check-drift.ts`

- `schemaKeys(config)` 는 `{ SECTIONS, CONFIG_KEYS, QUEUE_SCHEMA_KEYS }` 를 받아 `SECTIONS` 에서 finish, cleanup 을 뺀 절마다 `Object.keys(CONFIG_KEYS[절])` 를 돌려준다. queue 는 `QUEUE_SCHEMA_KEYS` 다. 표에 절이 없으면 건너뛰지 않고 `Error` 를 던져 실행을 실패시킨다(조용히 건너뛰던 빈틈을 막는다).
- `collect` 는 `core/config-keys.ts` 와 `core/config.ts` 를 함께 불러 위 값을 넘긴다. 주석과 출력 문구의 `core/config.ts` 를 `키 정의 표(core/config-keys.ts)` 로 고친다.
- `.claude/skills/docs-refresh/references/sources.md` 의 원본 설명(절별 `*_KEYS`)을 키 정의 표로 고친다.

### 2. `.claude/skills/docs-refresh/tests/check-drift.spec.ts`

- 실제 표로 `schemaKeys` 가 `SECTIONS` 에서 finish, cleanup 을 뺀 모든 절을 돌려주는지 보는 테스트를 더한다.
- 표에 절 하나가 빠진 입력이면 `schemaKeys` 가 던지는 테스트를 더한다.
- 기존 queue 테스트와 문구 테스트는 새 입력과 새 문구로 고친다.

### 3. `skills/orch/scripts/core/config.ts`, `skills/orch/scripts/lib/config.ts`

- 절별 `*_KEYS`(queue 문서 몫 목록과 `CLEANUP_KEYS` 제외)와 `section` 을 지운다. 머리 주석의 `section` 설명을 고친다.
- `core/docker.ts`, `lib/docker.ts`, `core/test-times.ts` 의 다시 내보내기를 지운다. `core/config-schema.ts` 의 짝 규칙은 `Object.keys(REMOTE)` 를 쓴다. `core/queue-options.ts`, `core/config-keys.ts` 의 낡은 주석(`<절>_KEYS`, 옮기지 않은 절은 section)을 고친다.

### 4. 테스트

- `core-config-zone.spec.ts` 와 `config-zone-queue-readers.spec.ts` 의 `*_KEYS` 와 `Object.keys(표)` 비교는 같은 값끼리 비교가 되므로 지우고, `Object.keys(CONFIG_KEYS)` 와 `SECTIONS` 가 같은지만 본다.
- `core-config-schema.spec.ts`, `config-zone-board-readers.spec.ts`, `lib-config.spec.ts` 는 지운 이름 대신 `Object.keys(CONFIG_KEYS.<절>)` 을 쓴다.
- `lib-config.spec.ts` 의 `section` 테스트는 `rawSection` 으로 바꾸고 메시지는 타입 구역의 한 꼴로 본다.

## 검증

```bash
node --test .claude/skills/docs-refresh/tests/check-drift.spec.ts
node .claude/skills/docs-refresh/scripts/check-drift.ts
node --test skills/orch/tests/core-config-zone.spec.ts skills/orch/tests/core-config-schema.spec.ts skills/orch/tests/lib-config.spec.ts skills/orch/tests/config-zone-board-readers.spec.ts skills/orch/tests/config-zone-queue-readers.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `.claude/skills/docs-refresh/scripts/check-drift.ts` | 수정 |
| `.claude/skills/docs-refresh/tests/check-drift.spec.ts` | 수정 |
| `.claude/skills/docs-refresh/references/sources.md` | 수정 |
| `skills/orch/scripts/core/config.ts` | 수정 |
| `skills/orch/scripts/lib/config.ts` | 수정 |
| `skills/orch/scripts/core/docker.ts` | 수정 |
| `skills/orch/scripts/lib/docker.ts` | 수정 |
| `skills/orch/scripts/core/test-times.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/scripts/core/queue-options.ts` | 수정 (주석) |
| `skills/orch/scripts/core/config-keys.ts` | 수정 (주석) |
| `skills/orch/tests/core-config-zone.spec.ts` | 수정 |
| `skills/orch/tests/core-config-schema.spec.ts` | 수정 |
| `skills/orch/tests/lib-config.spec.ts` | 수정 |
| `skills/orch/tests/config-zone-board-readers.spec.ts` | 수정 |
| `skills/orch/tests/config-zone-queue-readers.spec.ts` | 수정 |
