# Phase 01. 결과 파일 해석과 판단 함수, 설정 절

**Execution profile**: standard

## 목표

`core/test-times.ts` 에 결과 파일 해석(`parseRunTestsSummary`, `parseJunit`), 기록 줄 꼴, `judge`, 주간 상위 목록(`top`)을 순수 함수로 만들고, 설정 절 `test_times` 를 더한다.

**범위 외**: 파일 읽기, 쓰기, gh 조회, 루프 단계(phase 02), 문서(phase 03).

## 컨텍스트

**요구사항**: REQ2, REQ4, REQ9

**근거 문서**: `docs/features/test-speed/spec.md`, `docs/features/test-speed/design.md`

- core 는 파일과 네트워크를 만지지 않는다. import 경계는 `skills/orch/tests/core-boundary.spec.ts` 가 본다.
- 설정 절은 `core/config.ts` 의 `Section`, `SECTIONS`, `<절>_KEYS` 와 `core/config-schema.ts` 의 `KEYS` 가 함께 갖는다. `skills/orch/tests/core-config-schema.spec.ts` 의 절 목록과 `fixtures/config-samples.ts` 의 표본도 함께 고친다.
- summary.txt 줄 꼴은 `scripts/run-tests.ts` 머리 주석의 `통과 <이름> <초>s`, `실패 <이름> <초>s (...)`, 끝 줄 `결과: ... 걸린 시간 Ss` 다.

## 의도 메모

- `tsc`, `plugin test` 줄은 파일이 아니라 기록의 `files` 에 넣지 않는다(이름이 `.ts` 테스트 경로가 아니면 뺀다).
- JUnit 은 testsuite 의 `file` 속성, 없으면 `name` 을 묶음 이름으로 쓴다. 실패는 testsuite 의 failures+errors 가 0 보다 크거나 안의 testcase 에 failure/error 가 있으면이다.

## 작업 항목

### 1. `skills/orch/scripts/core/test-times.ts`

`TimesRecord`, `parseRunTestsSummary(text)`, `parseJunit(xml)`, `mergeShards`, `judge(records, settings, now)`, `topFiles(records, settings, limit)`, `testTimesSettings(config)`.

### 2. `core/config.ts`, `core/config-schema.ts`

`test_times` 절과 `TEST_TIMES_KEYS`.

### 3. `skills/orch/tests/test-times-core.spec.ts`

기록 3회, 5회, 4주 전 기록 있음과 없음(4회, 5회), 끊긴 실행, 실패한 파일, 기준값 설정, JUnit 표본(Gradle, Playwright).

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/test-times-core.spec.ts skills/orch/tests/core-config-schema.spec.ts skills/orch/tests/core-boundary.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/test-times.ts` | 신규 |
| `skills/orch/scripts/core/config.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/tests/test-times-core.spec.ts` | 신규 |
| `skills/orch/tests/fixtures/test-times/` | 신규 |
| `skills/orch/tests/core-config-schema.spec.ts` | 수정 |
| `skills/orch/tests/fixtures/config-samples.ts` | 수정 |
