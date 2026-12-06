# Phase 01. remote 설정 절과 heavy.local_only

**Execution profile**: standard

## 목표

저장소 설정에 `remote` 절(`host`, `commands`, `when`, `slots`, `node`, `secrets`)과 `heavy.local_only` 를 더하고, 명령이 원격 대상인지 판정하는 순수 함수를 만든다.

**범위 외**: 실제 원격 실행과 대기열 분기(phase 2), doctor(phase 3).

## 컨텍스트

**요구사항**: REQ12, REQ16

**근거 문서**: `docs/features/machine-load/spec.md`, `docs/features/machine-load/design.md` "저장소 설정 변경", "원격 실행(PR4)"

절 목록은 `skills/orch/scripts/core/config.ts` 의 `SECTIONS`, 키 검사는 `core/config-schema.ts` 의 `KEYS` 를 따른다. heavy 절 판정은 `core/heavy.ts` 의 `compileHeavy` 가 소유한다.

## 의도 메모

- `host` 는 ssh 별칭 하나다. `-` 로 시작하는 값은 ssh 옵션으로 읽히므로 영문, 숫자로 시작하는 별칭 꼴만 받는다.
- `node`, `secrets` 는 준비 목록(REQ14)을 위해 더한다. `secrets` 는 이름만 적고 값은 보내지 않는다.
- 원격 판정은 heavy 분류와 같은 조각 나누기를 쓴다. 조각 하나라도 `local_only` 에 맞으면 원격이 아니다.

## 작업 항목

### 1. `core/config.ts`, `core/heavy.ts`, `core/config-schema.ts`, `lib/config.ts`

`remote` 절과 `REMOTE_KEYS`, `HEAVY_KEYS` 에 `local_only`. `core/remote.ts` 에 `remoteSettings(body)` 판정(없으면 null).

### 2. 테스트 `skills/orch/tests/remote-run-config.spec.ts`

remote 절 없음이면 null, 틀린 별칭과 정규식 거절, local_only 가 원격 대상을 막는 경우.

## 검증

```bash
node --test skills/orch/tests/remote-run-config.spec.ts skills/orch/tests/core-config-schema.spec.ts skills/orch/tests/config-docs.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/config.ts` | 수정 |
| `skills/orch/scripts/core/heavy.ts` | 수정 |
| `skills/orch/scripts/core/remote.ts` | 신규 |
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/scripts/lib/config.ts` | 수정 |
| `skills/orch/tests/remote-run-config.spec.ts` | 신규 |
| `docs/data-schema.md` | 수정 |
