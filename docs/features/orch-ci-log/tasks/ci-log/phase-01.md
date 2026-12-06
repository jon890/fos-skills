# Phase 01. 로그 정리와 줄 고르기 순수 함수

**Execution profile**: standard

## 목표

job 로그 문자열에서 제어 문자를 지우고 실패 줄을 고르는 순수 함수와, 인자와 롤업 행을 나누는 순수 함수를 만든다.

**범위 외**: GitHub 호출, 파일 쓰기, 명령 표(phase-02).

## 컨텍스트

**요구사항**: REQ2, REQ3

**근거 문서**: `docs/features/orch-ci-log/spec.md`, `docs/features/orch-ci-log/design.md`

- 롤업 행은 `gh pr view --json statusCheckRollup` 의 원래 행이다. `skills/orch/scripts/core/checks.ts` 의 `currentChecks`, `judgeChecks`, `failedCheck` 를 그대로 쓴다.
- job 행 기준은 `skills/orch/scripts/lib/gh.ts` 의 `baseWorkflowFailed` 와 같다(호스트와 저장소가 같고 경로가 `/<저장소>/actions/runs/<n>/job/<n>`).
- 테스트는 `node:test` 와 `node:assert/strict` 다(`skills/orch/tests/board-auto-check.spec.ts` 참고).

## 의도 메모

- `scripts/core/` 에 둔다. 묶음 폴더에는 명령 표의 진입 스크립트만 둔다(`tests/script-folders.spec.ts`, ADR-028).
- 진행 중 판정은 `pendingRow` 가 내보내지지 않아 `CiCheck.status` 대응을 주석과 함께 둔다.

## 작업 항목

### 1. `skills/orch/scripts/core/ci-log.ts`

- `parseTarget(arg: string | undefined, job: string | undefined)`: 없음 → `{ kind: 'branch' }`, 숫자 → `{ kind: 'pr', number }`, job 주소 → `{ kind: 'job', host, slug, run, job }`, `--job` 숫자 → `{ kind: 'job-id', job }`, 그 밖과 둘을 함께 준 것은 오류 문자열.
- `cleanLog(text)`: CSI(`\x1b[...X`), OSC, 그 밖의 C0 제어 문자(탭과 줄바꿈 빼고), `\r` 를 지우고, 줄 머리의 `YYYY-MM-DDTHH:MM:SS.fffffffZ ` 시각 도장을 지운다.
- `pickLines(clean, { max = 60, tail = 40 })`: 설계 "인터페이스와 데이터" 표의 꼴에 맞는 줄을 고른다. 넘치면 `… <n>줄 더(LOG 파일)` 한 줄. 없거나 `##[error]Process completed with exit code N.` 뿐이면 `{ tail: true, lines: 끝 40줄 }`.
- `splitChecks(rollup, head, host, slug)`: `{ failedJobs: {name, url, run, job}[], external: {name, url}[], pending: string[] }`. 실패이면서 job 행이면 failedJobs, 실패인데 job 행이 아니면 external, 진행 중이면 pending.

### 2. `skills/orch/tests/fb-ci-log.spec.ts` 의 순수 함수 테스트

- 걸리는 표본: 색 코드와 시각 도장이 섞인 이 저장소 run-tests 실패 로그(2026-12-06 실측을 줄인 것), node:test TAP `not ok`, spec `✖`, `AssertionError`, `error TS2345`.
- 걸리지 않는 표본: 통과 로그(`통과 …`, `##[group]`)에서 고른 줄이 없다. 알려진 꼴이 없고 끝맺음 줄만 있는 실패 로그는 끝 줄을 `tail` 로 낸다. 표본은 실행 47610731812 의 job 145959582909 로그(`gh api --allow-escape-sequences repos/jon890/fos-skills/actions/jobs/145959582909/logs`)를 줄여 쓴다.
- 제어 문자가 결과에 남지 않는다(`/[\x00-\x08\x0b-\x1f\x7f]/` 가 없다).
- `parseTarget` 의 다섯 꼴과 오류, `splitChecks` 의 실패, 외부, 진행 중 나누기.

## 검증

```bash
node --test skills/orch/tests/fb-ci-log.spec.ts skills/orch/tests/core-boundary.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/ci-log.ts` | 신규 |
| `skills/orch/tests/fb-ci-log.spec.ts` | 신규 |
