# Phase 02. 이슈 만들기와 붙이기의 lib

**Execution profile**: standard

## 목표

`lib/issues.ts` 가 이슈 기록 파일, 만들기(`ensureIssue`), 붙이기(`attachIssue`), 만든 뒤의 맡음, 보드 칸, Project 넣기를 갖는다.
명령, 요청 연결, 루프, 띄우기는 뒤 phase 가 이 함수를 부른다.

**범위 외**: `orch board issue` 명령과 요청 연결과 baseline 기록(phase 03), 루프(phase 04), 띄우기(phase 05).

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ3, REQ7, REQ9(만들기와 붙이기 직후 `claimIssue` 호출)

**근거 문서**: `docs/features/issue-tracking/design.md` 의 "인터페이스와 데이터", "실패와 일관성", `docs/features/multi-mac/design.md` 의 "맡음 판정"

- 맡음은 `lib/claims.ts` 의 `claimIssue`, `currentLogin`, `syncClaim`, `parseIssueUrl` 을 그대로 부른다. 고치지 않는다.
- 잠금은 `lib/handoff-records.ts` 의 `lockFile(repo)` 를 `lib/flock.ts` 의 `locked` 로 잡는다(`worker/launch-worker.ts` 의 `claimStartRefusal` 과 같은 방식). 기록 하나를 다루는 동안만 잡는다.
- 보드 쓰기는 `board.ts set <id> --issue <주소> --file <보드>` 를 `lib/proc.ts` 의 `run(scriptCommand(BOARD_BIN, ...))` 로 부른다(`lib/claims.ts` 의 `syncClaim` 과 같은 꼴).
- 머신 정책은 `lib/multi-mac-policy.ts` 의 `loadMachinePolicy` 다. `owner` 와 `self` 가 없으면 GitHub 를 부르기 전에 멈춘다. 저장소 slug 는 같은 파일의 `repoIdentity(cwd)` 다.
- 비공개 낱말은 `lib/private-words.ts` 의 `readPrivateWords()` 와 `textFindings` 다. 목록이 비면 만들지 않고 `ISSUE-SKIP <항목>: 비공개 낱말 목록이 없다` 다.

## 의도 메모

- GitHub 호출은 설계대로 한다. 만들기는 `gh issue create --repo <slug> --title --body`(출력이 주소), 닫기는 `gh issue close`(phase 04), Project 넣기는 `gh project item-add <번호> --owner <owner> --url <주소>` 다. 스펙 읽기는 `gh api repos/<slug>/contents/<경로>?ref=<기본 브랜치>`, 응답 놓침 뒤 찾기는 `gh api repos/<slug>/issues?creator=<로그인>&since=<시각>&state=all` 이다.
- 저장소 사실(`ghRepoFacts`)만 공유 캐시를 쓴다. 이슈 목록, 이슈 상태, 스펙 내용 조회는 `cache: false` 다. 캐시된 옛 목록을 보면 같은 이슈를 두 번 만든다.
- 만들기 응답을 놓친 경우를 위해 `creating` 과 토큰을 먼저 기록한다.
- permanent 건너뜀은 스펙 파일의 `sha` 가 바뀌면 다시 판단한다. 기록에 `specSha` 를 둔다. 알림은 이유 글이 바뀔 때만 낸다.
- 항목 id 열쇠의 기록이 없으면 같은 기능 폴더 열쇠(`feature:<저장소 실경로>#<기능 폴더>`)의 `prepared` 나 `creating` 기록을 찾아 옮긴다. 띄우기가 id 를 정하지 못해 만든 이슈를 루프가 하나 더 만들지 않게 한다.

## 작업 항목

### 1. `skills/orch/scripts/lib/issues.ts` 신규

머리 주석이 기록 형식(`<orch 루트>/state/issues.json` 의 `baseline`, `items`)과 출력 줄(`ISSUE-CREATED`, `ISSUE-SKIP`, `ISSUE-LEAK`, `ISSUE-ATTACHED`, `ISSUE-PROJECT-ADDED`, `ISSUE-PROJECT-FAIL`, `ISSUE-BASELINE`, `ISSUE-CLOSED`, `ISSUE-CLOSE-HOLD`, `ISSUE-ORPHAN`)을 소유한다.
- `readIssues(repo)`, `writeIssues(repo, data)`(옆 파일에 쓰고 rename).
- `ensureIssue(repo, input: { item, featureRepo, folder, force?, board? , key? })` 는 설계 "이슈를 만드는 때" 의 조건, 저장소 조건, 스펙 읽기, 낱말 검사, 만들기, 맡음, 보드 칸, Project 를 차례로 하고 알림 줄을 돌려준다. `board: false` 면 보드에 적지 않고 `prepared` 로 둔다.
- `attachIssue(repo, input: { item, featureRepo, ref, board?, key? })`. `issues.enabled` 는 보지 않는다. 이슈가 열려 있고 같은 저장소여야 한다. 맡음 거절이면 `CLAIM-REFUSED` 줄과 ok false 다.
- 요청 연결 자리는 phase 03 이 채우는 함수 하나로 남긴다.

### 2. `skills/orch/scripts/lib/gh.ts` 에 `ghRepoFacts(cwd, slug)`

`gh api repos/<slug>` 한 번으로 `visibility`, `owner.login`, `default_branch` 를 읽는다. 실패하면 unknown 이다.

### 3. 대역 gh 넓히기 `skills/orch/tests/claims-fake-gh.ts`

`issue create`, `issue close`, 이슈 JSON 읽기(`--jq .title` 이면 제목만), 이슈 목록(creator, since), 저장소 사실, 스펙 내용(`contents`), `project item-add`, 만들기 뒤 실패(`failAfterCreate`)를 흉내 낸다. 기존 claims 테스트의 동작은 그대로다.

### 4. 테스트 `skills/orch/tests/issues.spec.ts` 신규

시나리오 이름 예: `test('설정을 켠 공개 저장소의 새 기능 항목에 이슈를 만들고 맡음 댓글과 보드 칸을 남긴다', ...)`.
- REQ1, REQ3, REQ9: 만들기 인자(제목, 본문의 목표와 스펙 링크와 표지), 맡음 댓글과 담당자, 보드 `issue` 칸.
- REQ3: 낱말 목록의 낱말이 든 제목과 본문은 만들기 호출이 없고 `ISSUE-LEAK` 에 위치만 있으며 낱말은 출력에 없다. 목록이 없으면 만들기 호출이 없다. 목표 절이 없으면 만들지 않는다.
- REQ2: 설정 없음은 gh 호출이 없다. 비공개 타인 소유, 저장소 조회 실패, 머신 정책 `self` 없음은 만들기가 없고 이유가 한 번만 나온다. 조회 실패는 다음 호출에서 다시 판단한다.
- REQ7: Project 설정의 `item-add` 인자, 대역 실패 뒤 이슈와 항목이 남고 `ISSUE-PROJECT-FAIL`, 설정이 없으면 Project 호출이 없다.
- 붙이기: 성공, 다른 쪽이 맡은 이슈는 거절과 보드 그대로, 같은 쪽이면 댓글이 늘지 않는다, 닫힌 이슈와 다른 저장소 이슈는 거절.
- 응답 놓침: 만들기 뒤 실패를 돌려주고 다시 부르면 토큰으로 찾아 이슈가 하나다.
- 경쟁: 두 프로세스가 같은 항목에 동시에 불러도 만들기 호출이 한 번이다.
- 기능 폴더 열쇠의 `prepared` 기록이 있으면 항목 id 로 부를 때 새로 만들지 않고 그 이슈를 쓴다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/issues.spec.ts skills/orch/tests/claims.spec.ts skills/orch/tests/claims-start.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/issues.ts` | 신규 |
| `skills/orch/scripts/lib/gh.ts` | 수정 (`ghRepoFacts`) |
| `skills/orch/tests/claims-fake-gh.ts` | 수정 (이슈, 저장소, Project 대역) |
| `skills/orch/tests/issues.spec.ts` | 신규 |
