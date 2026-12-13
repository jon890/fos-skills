# Phase 02. 포트와 gh 구현, 메모리 모델, 계약 테스트

**Execution profile**: standard

## 목표

GitHub 포트(`lib/github/port.ts`), 실제 gh 구현(`gh-port.ts`), 메모리 모델(`memory.ts`), 포트 밖 직접 호출 틀(`outside.ts`)을 만든다.
같은 시나리오를 두 구현에 돌려 같은 사실과 같은 실패 값을 내는지 계약 테스트로 본다.

**범위 외**: 호출부를 포트로 바꾸기(phase 3), 머지 전 검사 테스트 옮기기(phase 4).

## 컨텍스트

**요구사항**: REQ2, REQ4

**근거 문서**: `docs/features/github-port/design.md` 의 "책임과 경계", "인터페이스와 데이터", "메모리 모델", "녹화", `docs/adr/046-github-port-boundary.md`

- 포트를 고르는 자리는 `withRun`(`skills/orch/scripts/lib/proc.ts`)과 `withGhRetryableErrors`(`lib/gh.ts`)처럼 `AsyncLocalStorage` 다.
- gh 구현은 메서드마다 옮기기 전 호출부와 같은 `(args, opts)` 로 `gh()` 를 부른다. 옮길 호출부와 그 인자는 phase 3 의 작업 항목 표가 원본이다.
- 메모리 모델은 `lib/gh.ts` 의 `GhOffline`, `GhRateLimit`, `ghRetryable()` 과 `lib/gh-tick.ts` 의 `ghTickOffline`, `recordGhNetworkResult` 로 운영 처리와 같은 결과를 낸다. 응답 캐시는 흉내 내지 않는다.

## 의도 메모

- 포트 메서드는 이 PR 의 호출부가 쓰는 것만 둔다. 나머지는 그 호출부를 옮기는 PR 이 같은 규칙(옛 호출과 같은 인자, 고정 입력 기록으로 대조)으로 더한다(코디네이터 확인 2026-12-13). 설계의 "포트 (PR1)" 절에 이 차례를 적는다.
- 봇 리뷰는 설계대로 `pulls.reviews(ref, n, head, read)` 하나가 모든 쪽을 읽어 `BotReviewSnapshot` 을 돌려준다. 쪽을 넘기는 판단과 GraphQL 노드 해석은 순수 함수 `readReviewPages(fetchPage, head)`(`lib/github/review-pages.ts`)에 두고, gh 구현은 gh 로, 메모리 모델은 저장한 노드로 `fetchPage` 를 준다. `firstReviewOnly` 처럼 파일을 읽는 부분은 `lib/review-bot.ts` 에 남는다.
- 기본 포트는 `port.ts` 가 `gh-port.ts` 를 정적으로 import 해 정한다. 순환 검사는 `import type` 도 세므로 포트 타입은 `types.ts` 에 두고, gh 구현은 `lib/gh.ts` 대신 `lib/github/gh-call.ts`(옮긴 gh() 한 벌)를 import 한다(코디네이터 확인 2026-12-13).
- `GhFailure` 에 해석 실패의 원래 예외를 담는 `error?: unknown` 을 더한다. 옛 호출부가 그 예외를 그대로 던지는 곳(`requiredChecks` 의 해석 오류)이 있어서다.

## 작업 항목

### 1. `skills/orch/scripts/lib/github/gh-call.ts`(옮긴 gh() 한 벌)의 판별 자리

- `ghDirect` 가 틱 건너뛰기로 끝낸 결과에 `skipped: true` 를 더한다(`RunResult & { skipped?: true }`). stderr 글은 그대로다.
- `export function ghRetryable(): boolean` 으로 `withGhRetryableErrors` 안인지 알려 준다.
- `ghDirect` 의 한도 자원 판별(`rest`, `search`, `graphql`)을 `export function ghResource(args)` 로 뺀다. 메모리 모델이 같은 자원 이름을 쓴다.

### 2. `skills/orch/scripts/lib/github/port.ts`(신규)

- 타입: `RepoRef`, `Read`, `GhFailure`, `Got<T>`, `PrFacts`, `PrField`, `CheckSnapshot`, `HeadRun`(core 에서 가져온다), `RunInfo`, `JobInfo`, `CommitStatus`, `WorkflowRun`, `PrFile`, `PrText`.
- interface `GitHub { repos; pulls; checks }`. 메서드: `repos.requiredChecks`, `currentUser`, `permission`, `info(ref, shape)`; `pulls.view(ref, n, fields, { fresh, shape })`, `files(ref, n, shape)`, `texts(ref, n, kind)`, `reviews(ref, n, head, { timeoutMs })`, `unresolvedThreads(ref, pr, command)`, `updateBranch(ref, n, expectedHead)`; `checks.rollup`, `headRuns`, `run`, `job`, `runJobs`, `commitStatuses`, `checkRun`, `jobLog`, `reviewRuns`, `rerunFailed`, `rateLimitReset`.
- `withGitHub(port, action)`, `github()`. 밖이면 `gh-port.ts` 의 gh 구현이다.
- 읽기 메서드는 `read?: Read & { cwd?, cache?, ttl? }` 처럼 옛 호출부마다 다른 옵션(공유 캐시 여부, cwd 유무)을 고를 칸을 둔다. 예: `actions/runs/<id>` 는 `lib/merge-readiness.ts` 가 공유 캐시로, `queue/steps/checks.ts` 가 `cache: false` 로 부른다.
- `failureText(f)` 로 `ghJson` 과 같은 실패 글(`<command> 가 종료 코드 N 로 끝났다: ...`, `의 출력이 JSON 이 아니다`)을 만든다.
- `renderShape(shape, facts)` 로 `--jq` 옛 꼴의 글을 만든다(머지 큐 `field()` 가 돌려주던 글).

### 3. `skills/orch/scripts/lib/github/gh-port.ts`(신규)

- `export const ghArgv` 객체에 메서드마다 인자와 옵션을 만드는 순수 함수를 둔다.
- `export let ghCall = gh` 와 `withGhCall(fn, action)` 으로 바꿔 넣을 자리를 둔다.
- 응답 해석: `--jq` 꼴(shape)마다 글을 사실로 읽는 `parseShape`. 실패는 `{ kind: 'skipped' | 'timeout' | 'exit' | 'parse', code, stderr, command }`.
- 실패 판별 차례: `skipped` 표시 → `timedOut` → 종료 코드 → JSON 해석.

### 4. `skills/orch/scripts/lib/github/memory.ts`(신규)

- `class MemoryGitHub implements GitHub`. 상태: 저장소 사실(필수 체크, 사용자, 권한, 공개 여부, URL), PR 사실과 스레드 수, REST 글, 봇 리뷰 GraphQL 노드, 실행과 job, 체크 실행, job 로그, 커밋 상태, 리뷰 워크플로 실행.
- 실패 꾸미기 `failNext(method, failure)`: 종료 코드와 stderr, 시간 초과, 연결 실패, API 한도(자원, 초기화 시각). 연결 실패와 한도는 `ghRetryable()` 이면 `GhOffline`, `GhRateLimit` 을 던지고, 연결 실패는 `recordGhNetworkResult` 로 틱 표시를 남긴다. 호출마다 먼저 `ghTickOffline()` 을 본다.
- 시간에 따라 바뀌는 상태: `onCall(method, n, change)` 로 "n 번째 호출에서 상태를 이렇게" 를 등록한다.
- 호출 기록 `calls: { method, args }[]`.

### 5. `skills/orch/scripts/lib/github/outside.ts`(신규)

- 빈 틀과 `withOutside(stub, action)`, `outside()`. PR1 에는 옮길 함수가 없다(설계 표의 배포 조회와 base workflow 조회는 PR2, PR3 파일에 있다).

### 6. 녹화와 계약 테스트

- `skills/orch/tests/fixtures/github-record.ts`(신규): `--record` 를 줄 때만 실제 gh 를 불러 `skills/orch/tests/fixtures/github-recorded/<시나리오>.json` 을 쓴다. 로그인 이름과 주소를 정해진 값으로 바꾸고 비공개 낱말 검사(`lib/private-words.ts` 의 `textFindings`)를 지나야 저장한다. 이 worker 가 한 번 돌려 결과를 커밋한다.
- 녹화 대상은 공개 저장소 `jon890/fos-skills` 의 머지된 PR 과 그 HEAD 의 Actions 실행이다. 읽기만 받는다.
- 시나리오마다 `source` 칸에 `recorded`(실제 응답) 또는 `synthetic`(합성)을 적는다. 실패(종료 코드, 시간 초과, 건너뜀, 연결 실패, 한도)와 쓰기(`updateBranch`, `rerunFailed`)는 실제 GitHub 를 바꾸거나 일으킬 수 없어 합성한다.
- `skills/orch/tests/github-contract.spec.ts`(신규): 시나리오마다 gh 구현은 `withGhCall` 로 녹화를 돌려주고, 받은 `(args, opts)` 가 녹화와 다르면 실패한다. 메모리 모델은 같은 사실로 시작한다. 두 결과(사실 값, 실패 값)가 같은지 본다. 실패 시나리오: 종료 코드, 시간 초과, 건너뜀, 연결 실패, 한도.
- `skills/orch/tests/gh-tick.spec.ts`(신규): `withGhTick` 안에서 연결 실패 뒤 다음 `gh()` 가 실행 없이 `skipped` 로 끝난다.
- `skills/orch/tests/github-port.spec.ts`(신규): `github()` 가 `withGitHub` 밖이면 gh 구현, 안이면 준 포트다. gh 구현을 import 하지 않은 새 node 프로세스에서 `port.ts` 만 import 해 `github()` 를 불러도 gh 구현이 나온다. `renderShape`, `failureText` 의 글.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/github-contract.spec.ts skills/orch/tests/gh-tick.spec.ts skills/orch/tests/github-port.spec.ts skills/orch/tests/lib-gh.spec.ts skills/orch/tests/core-boundary.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/gh.ts` | 수정 (gh-call.ts 의 새 이름을 다시 내보냄) |
| `skills/orch/scripts/lib/github/gh-call.ts` | 수정 (skipped 표시, ghRetryable, ghResource) |
| `skills/orch/scripts/lib/github/types.ts` | 신규 |
| `skills/orch/scripts/lib/review-bot.ts` | 수정 (GraphQL 노드 타입을 review-pages.ts 로 옮김) |
| `skills/orch/scripts/lib/github/port.ts` | 신규 |
| `skills/orch/scripts/lib/github/gh-port.ts` | 신규 |
| `skills/orch/scripts/lib/github/memory.ts` | 신규 |
| `skills/orch/scripts/lib/github/outside.ts` | 신규 |
| `skills/orch/scripts/lib/github/review-pages.ts` | 신규 |
| `docs/features/github-port/design.md` | 수정 (포트 메서드 차례, queue-gate-run.ts 삭제를 PR2 로) |
| `skills/orch/tests/fixtures/github-record.ts` | 신규 |
| `skills/orch/tests/fixtures/github-recorded/*.json` | 신규/수정 |
| `skills/orch/tests/github-contract.spec.ts` | 신규 |
| `skills/orch/tests/gh-tick.spec.ts` | 신규 |
| `skills/orch/tests/github-port.spec.ts` | 신규 |
