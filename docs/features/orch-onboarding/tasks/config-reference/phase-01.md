# Phase 01. 설정 검사표에 키별 설명과 기본값을 붙인다

**Execution profile**: standard

## 목표

`skills/orch/scripts/core/config-schema.ts` 의 `KEYS` 항목마다 설명과 기본값, 상태(활성, 옛 설정)를 붙여 조회와 참고 파일이 같은 목록을 쓰게 한다.

**범위 외**: 참고 파일 쓰기(phase 2), `config show --all`(phase 3), `orch init`(다음 PR).

## 컨텍스트

**요구사항**: REQ1

**근거 문서**: `docs/features/orch-onboarding/spec.md`, `docs/features/orch-onboarding/design.md`

- `Check` 타입에 `doc: KeyDoc` 을 필수로 더해 키가 빠지면 타입 검사가 막는다. 설명만 담는 별도 목록은 만들지 않는다(설계 "책임과 경계").
- 기본값은 세 종류다. 값, 없음(이유), 계산되는 기본값(설명). 고정 하위 키가 있는 객체(`queue.auto_review`, `pipeline.stall_ticks`, `board.task`)는 하위 키 설명을 둔다.
- 값 기본값은 core 의 이름 붙은 상수를 쓴다. `milestones.ts`, `auto-merge.ts` 의 인라인 값은 이름을 붙여 내보낸다. core 경계 때문에 import 할 수 없는 lib, 명령 쪽 기본값은 리터럴로 두고 테스트가 읽는 쪽 상수, 인자 기본값과 대조한다.
- 호환 안내를 위해서만 받는 키(`queue.skipped_is_missing`, `pipeline.ready_slots`, `routing.usage_boost`, `heavy.slots`, 읽는 코드가 없는 `pipeline` 예약 키)는 옛 설정으로 표시한다.

## 작업 항목

### 1. core/config-schema.ts

`KeyDoc`, `DefaultInfo` 타입, `docOf(section, key)`, `activeKeys()` 를 더한다. 모든 `KEYS` 항목에 `doc` 을 단다.

### 2. core/milestones.ts, core/auto-merge.ts

`DEFAULT_STEPS` 를 보드 문자열로 내보내는 `DEFAULT_STEP_LINES`, `DEFAULT_BLOCKED_AFTER_SEC`, `DEFAULT_AUTO_MERGE` 를 내보내고 읽는 코드가 같은 상수를 쓴다.

### 3. `skills/orch/tests/config-defaults.spec.ts`

모든 키에 설명이 있는지, 값 기본값이 읽는 쪽 상수와 인자 기본값(`queue/steps/options.ts` 의 `parseArgs`)과 같은지 본다.

## 검증

```bash
node --test skills/orch/tests/config-defaults.spec.ts skills/orch/tests/core-config-schema.spec.ts skills/orch/tests/config-schema-readers.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/scripts/core/milestones.ts` | 수정 |
| `skills/orch/scripts/core/auto-merge.ts` | 수정 |
| `skills/orch/tests/config-defaults.spec.ts` | 신규 |
