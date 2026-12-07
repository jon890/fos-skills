# Phase 02. 이슈 만들기와 붙이기의 lib, `orch board issue`, 요청 연결

**Execution profile**: standard

## 목표

`lib/issues.ts` 가 이슈 기록 파일, 만들기(`ensureIssue`), 붙이기(`attachIssue`), Project 넣기, 요청 연결을 갖고, `orch board issue <항목> [--attach <번호 또는 주소>]` 로 부른다.
`orch config set issues.enabled true` 가 그 순간의 기능 항목 목록을 baseline 으로 남긴다.

**범위 외**: 루프의 이슈 단계와 닫기(phase 03), 띄우기 연결(phase 04).

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ3, REQ4, REQ7, REQ8, REQ9(만들기와 붙이기 직후 `claimIssue` 호출)

**근거 문서**: `docs/features/issue-tracking/design.md` 의 "인터페이스와 데이터", "실패와 일관성", `docs/features/multi-mac/design.md` "맡음 판정"

- 맡음은 `lib/claims.ts` 의 `claimContext`, `claimIssue`, `syncClaim` 을 그대로 부른다. 고치지 않는다.
- 잠금은 `lib/handoff-records.ts` 의 `lockFile(repo)` 를 `lib/flock.ts` 의 `locked` 로 잡는다(`worker/launch-worker.ts` 의 `claimStartRefusal` 과 같은 방식). 기록 하나를 다루는 동안만 잡는다.
- 보드 쓰기는 `board.ts set <id> --issue <주소> --file <보드>` 를 `lib/proc.ts` 의 `run(scriptCommand(BOARD_BIN, ...))` 로 부른다(`lib/claims.ts` 의 `syncClaim` 과 같은 꼴).
- 머신 정책은 `lib/multi-mac-policy.ts` 의 `loadMachinePolicy` 다. `owner` 와 `self` 가 없으면 GitHub 를 부르기 전에 멈춘다.
- 저장소 slug 는 `lib/multi-mac-policy.ts` 의 `repoIdentity(cwd)` 로 읽는다.
- 요청 기록은 `lib/requests.ts` 의 `requestOfItem`, `readRequestStrict` 검사, `requestText`, `requestResponse` 를 고친다. 기록 쓰기는 같은 파일의 `withFileLock(recordFile(...))` 안에서 `response_version` 을 올린다.
- 비공개 낱말은 `readPrivateWords()` 와 `textFindings` 다. 목록이 비면 만들지 않고 `ISSUE-SKIP <항목>: 비공개 낱말 목록이 없다` 다.
- 명령 등록은 `lib/commands.ts` 의 board 묶음에 `issue` 를 더하고 `board/board-issue.ts` 가 받는다(`board/board-claim.ts` 의 꼴).
- 설정 저장 뒤 동작은 `config/orch-config.ts` 의 `updateConfig` 뒤, 바뀐 키가 `issues.enabled` 일 때 `lib/issues.ts` 의 `recordBaseline` 이나 `dropBaseline` 을 부른다.

## 의도 메모

- GitHub 호출은 대역이 흉내 내기 쉽게 `gh api` 로 한다. 이슈 만들기는 `POST repos/<slug>/issues`, 닫기는 `PATCH repos/<slug>/issues/<n> state=closed state_reason=<completed|not_planned>`, 스펙 읽기는 `repos/<slug>/contents/<경로>?ref=<기본 브랜치>`, 저장소 사실은 `repos/<slug>` 다. Project 넣기만 `gh project item-add <번호> --owner <owner> --url <주소>` 다.
- `lib/gh.ts` 에 `ghRepoFacts(cwd, slug)` 를 더한다. 공유 캐시를 쓰는 `gh api repos/<slug>` 한 번으로 `visibility`, `owner.login`, `default_branch` 를 읽는다. 실패하면 unknown 이다.
- 만들기 응답을 놓친 경우를 위해 `creating` 과 토큰을 먼저 기록하고, 재시도에서 `repos/<slug>/issues?creator=<로그인>&since=<기록 시각>&state=all` 로 토큰 표지를 찾는다.
- permanent 건너뜀은 스펙 파일의 `sha` 가 바뀌면 다시 판단한다. 기록에 `specSha` 를 둔다.

## 작업 항목

### 1. `skills/orch/scripts/lib/issues.ts` 신규

머리 주석이 기록 형식(`<orch 루트>/state/issues.json` 의 `baseline`, `items`)과 출력 줄(`ISSUE-CREATED`, `ISSUE-SKIP`, `ISSUE-LEAK`, `ISSUE-ATTACHED`, `ISSUE-PROJECT-ADDED`, `ISSUE-PROJECT-FAIL`, `ISSUE-BASELINE`, `ISSUE-CLOSED`, `ISSUE-CLOSE-HOLD`, `ISSUE-ORPHAN`)을 소유한다.
- `readIssues(repo)`, `writeIssues(repo, data)`(옆 파일에 쓰고 rename), `recordBaseline(repo)`, `dropBaseline(repo)`.
- `ensureIssue(repo, input: { item, featureRepo, folder, status, force? }): Promise<string[]>` 는 설계 "이슈를 만드는 때" 의 조건, 저장소 조건, 스펙 읽기, 낱말 검사, 만들기, 맡음, 보드 칸, Project, 요청 연결을 차례로 한다. 알림 줄을 돌려준다.
- `attachIssue(repo, input: { item, featureRepo, ref }): Promise<{ ok: boolean; lines: string[] }>`. `issues.enabled` 는 보지 않는다. 맡음 거절이면 `CLAIM-REFUSED` 줄과 ok false 다.
- 보드에 적지 않고 기록을 `prepared` 로 남기는 모드(`board: false`)를 둔다. phase 04 의 띄우기가 쓴다.

### 2. `skills/orch/scripts/lib/gh.ts` 에 `ghRepoFacts` 추가

### 3. `skills/orch/scripts/lib/requests.ts` 의 `issue` 칸

`RequestRecord.issue?: string`, `readRequestStrict` 의 꼴 검사, `requestText` 의 `이슈: <주소>` 줄, `requestResponse` 의 `issue` 칸, `linkRequestIssue(repo, number, url)`.

### 4. `skills/orch/scripts/board/board-issue.ts` 신규와 `lib/commands.ts` 등록

`orch board issue <항목>` 은 `ensureIssue` 를 `force` 로 한 번 부르고 Project 실패 기록이면 다시 넣는다. `--attach` 는 `attachIssue` 다. 종료 코드 0 성공, 1 거절이나 실패, 2 사용법.

### 5. `config/orch-config.ts` 의 baseline 분기

### 6. 테스트

- `skills/orch/tests/claims-fake-gh.ts` 를 넓힌다: 이슈 만들기(POST `repos/<slug>/issues`), 이슈 읽기 JSON(`--jq .title` 이면 제목만), 닫기(PATCH state), 이슈 목록(creator, since), 저장소 사실(`repos/<slug>`), 스펙 내용(`contents`), `project item-add`, 지정한 호출 뒤 실패(`failAfter`).
- `skills/orch/tests/issues.spec.ts` 신규. 시나리오 이름 예: `test('설정을 켠 공개 저장소의 새 기능 항목에 이슈를 만들고 맡음 댓글과 보드 칸을 남긴다', ...)`.
  - REQ1, REQ3: 만들기 인자(제목, 본문의 목표와 스펙 링크와 표지), 맡음 댓글, 보드 `issue` 칸.
  - REQ3: 낱말 목록의 낱말이 든 제목과 본문은 만들기 호출이 없고 `ISSUE-LEAK` 에 위치만 있다. 목록이 없으면 만들기 호출이 없다.
  - REQ2: 설정 없음은 gh 호출이 없다. 비공개 타인 소유, 저장소 조회 실패, 머신 정책 `self` 없음은 만들기가 없고 이유가 한 번만 나온다. 조회 실패는 다음 호출에서 다시 판단한다.
  - REQ4: 요청 기록이 있는 항목에서 만든 뒤 `orch request show` 글과 응답에 이슈가 있고 만들기 인자에 요청 제목과 보낸 저장소가 없다.
  - REQ7: Project 설정의 `item-add` 인자, 대역 실패 뒤 이슈와 항목이 남고 `ISSUE-PROJECT-FAIL`, `orch board issue` 가 다시 넣는다.
  - REQ8: `--attach` 성공, 다른 쪽이 맡은 이슈는 거절과 보드 그대로, 같은 쪽이면 댓글이 늘지 않는다.
  - 응답 놓침: 만들기 뒤 실패를 돌려주고 다시 부르면 이슈가 하나다. 두 프로세스가 동시에 불러도 만들기 호출이 한 번이다.
  - baseline: `orch config set issues.enabled true` 뒤 기존 기능 항목은 만들지 않고 새 항목은 만든다. 설정 파일을 직접 고친 경우 `ISSUE-BASELINE` 이 한 번 나온다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/issues.spec.ts skills/orch/tests/claims.spec.ts skills/orch/tests/claims-start.spec.ts skills/orch/tests/core-issue-text.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/issues.ts` | 신규 |
| `skills/orch/scripts/lib/gh.ts` | 수정 (`ghRepoFacts`) |
| `skills/orch/scripts/lib/requests.ts` | 수정 (`issue` 칸) |
| `skills/orch/scripts/board/board-issue.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 (board issue 등록) |
| `skills/orch/scripts/config/orch-config.ts` | 수정 (baseline 분기) |
| `skills/orch/tests/claims-fake-gh.ts` | 수정 (이슈, 저장소, Project 대역) |
| `skills/orch/tests/issues.spec.ts` | 신규 |
