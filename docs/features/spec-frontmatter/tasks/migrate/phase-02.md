# Phase 02. 저장소 설정 `worker.require_frontmatter` 로 새 시작에 YAML 을 요구한다

**Execution profile**: standard

## 목표

설정을 켠 저장소에서 처음 띄우는 줄 형식 지시서는 시작을 막고 전환 도구를 안내한다. 이미 띄운 기록이 있는 지시서는 경고만 낸다.

**범위 외**: 다른 저장소의 설정 변경(코디네이터가 머지 뒤 켠다).

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/spec-frontmatter/spec.md`, `docs/features/spec-frontmatter/design.md`

- 코디네이터 대리 결정(2026-12-07): 스위치는 저장소 설정 키 `worker.require_frontmatter`(기본 false), 전환 확인은 저장소별.
- 설정 키: `core/config-schema.ts` 의 KEYS.worker, `core/config.ts` 의 WORKER_KEYS, 테스트 표본 `tests/fixtures/config-samples.ts`, 참고 파일 `references/config-reference.md`(생성).
- 시작 검사: `scripts/spec/spec-lint.ts` 의 lint 에서 legacy 대상 지시서에 "전환" 경고를 낸다. launch-worker 의 lintGate 가 막을 발견을 거부하고 "보드" 발견은 --lint-ack 으로 넘기지 못한다(boardFindings).
- 신규 여부: launch-worker 가 이어 띄우면 `--active` 로 넘긴다. 그 밖의 재시작은 `lib/launched.ts` 의 allLaunches 와 `lib/launch-history.ts` 의 launchHistory 의 spec 경로로 판단한다(설계 "실패와 일관성").

## 의도 메모

- 설정을 켠 뒤 막는 발견은 --lint-ack 으로 넘기지 못하게 한다. 넘기면 요구가 의미 없어진다.

## 작업 항목

### 1. 설정 키

`worker.require_frontmatter` 를 bool 로 받고 설명과 기본값 false 를 둔다.

### 2. `spec-lint.ts`

설정이 true 이고 대상 지시서가 줄 형식이며 활성 목록과 띄우기 기록에 없으면 `전환` 막을 발견을 낸다. 문구에 `orch spec migrate <지시서>` 를 안내한다.

### 3. `launch-worker.ts`

boardFindings 처럼 `전환` 막을 발견도 --lint-ack 으로 넘기지 않는다.

### 4. 테스트

`tests/spec-lint.spec.ts` 에 꺼짐, 켜짐과 새 지시서, 켜짐과 띄운 기록, 켜짐과 활성 목록 사례를 더한다. `tests/launch-worker-functions.spec.ts` 에 전환 발견의 거부를 더한다.

## 검증

```bash
node --test skills/orch/tests/spec-lint.spec.ts skills/orch/tests/launch-worker-functions.spec.ts skills/orch/tests/config-defaults.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/scripts/core/config.ts` | 수정 (WORKER_KEYS) |
| `skills/orch/scripts/spec/spec-lint.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/tests/spec-lint.spec.ts` | 수정 |
| `skills/orch/tests/launch-worker-functions.spec.ts` | 수정 |
| `skills/orch/tests/fixtures/config-samples.ts` | 수정 |
