# gh 호출 예산

자동 조회로 GitHub 서버에 주는 부하를 줄이기 위한 규칙이다. 코디네이터와 worker 가 직접 CI 를 기다릴 때는
`orch queue gate "$PR" --wait` 를 쓴다. `gh run watch` 도 `--interval 60` 이상을 준다.

## 공유 캐시

orch 의 gh 실행은 `scripts/lib/github/gh.ts` 를 거친다. 같은 인자의 읽기 조회 결과를 orch 작업 폴더의
`state/gh/cache/` 에 저장한다. 같은 저장소의 워크트리와 프로세스가 잠금과 응답 파일을 함께 쓴다.
호스트, 저장소, 실행 파일과 인자가 다르면 다른 키다. PR 번호를 생략한 조회는 작업 폴더도 구분한다.

| 조회 | 기본 TTL | 이유 |
| --- | --- | --- |
| 열린 PR 공유 스냅샷 | 60초 | 코디네이터와 worker 가 같은 목록에서 head 와 base 를 고른다 |
| 종료 PR 이 있는 `pr list --state merged/closed` 기록 조회 | 86400초 | 이미 찾은 과거 결과를 다시 읽는 횟수를 줄인다 |
| 종료 PR 이 없는 기록 조회 | 60초 | PR 이 끝나면 다음 조회에서 찾는다 |
| 표시·목록용 `pr view`, `pr list`, `pr checks`, `run list`, `run view` | 60초 | 같은 표시용 조회를 함께 쓴다 |
| 표시용 REST GET, GraphQL query | 60초 | 같은 API 조회가 겹치면 응답을 함께 쓴다 |
| 표시용 브랜치 규칙 GET | 300초 | 자주 바뀌지 않는 규칙을 함께 쓴다 |
| `repo view` | 300초 | 저장소 URL 은 PR 상태보다 드물게 바뀐다 |

열린 PR 스냅샷은 루프의 PR 목록, 보드, 충돌 확인, 자동 진행, 세션과 worker 의 PR 찾기에 필요한 JSON 필드를 모아 한 번 읽는다.
호출마다 head 와 base 가 일치하는 행에서 요청한 개수와 필드만 돌려준다. 목록이 한도에 닿아 필요한 결과가 부족하면 원래 조건으로 다시 조회한다.
마이그레이션에 쓰는 변경 파일 목록과 `--state all` 로 진행 중인 PR 까지 함께 읽는 조회는 각각 기존 인자로 조회한다.

최근 머지를 찾는 보드와 worker 감시 조회는 일반 목록 TTL 을 적용한다. 라우팅 기록은 같은 브랜치에 새 작업이 시작되면 종료 PR 목록을 새로 읽는다. 이전 작업의 PR 만 끝났으면 일반 목록 TTL 을 적용한다. 기록하기 전에는 PR 번호로 현재 상태를 확인한다.
worker 를 띄우기 직전의 `orch board auto-check`, 머지 직후의 후속 PR 조회와 마지막 PR 판정, 삭제할 브랜치의 열린 PR 보호 조건은 GitHub 에서 새로 읽는다.

비공개 낱말 검사(worker 훅, 머지 전 검사, doctor)의 저장소 공개 여부는 이 캐시와 따로 머신 폴더의 `repo-visibility.json` 에 저장소마다 1시간(읽지 못한 결과는 10분) 기억한다.
훅 사본은 `scripts/lib/github/gh.ts` 를 쓰지 못해 gh 를 직접 부르므로, 같은 저장소의 연속 커밋이 커밋마다 묻지 않게 하려는 것이다. 목록이 비었으면 묻지 않는다.

실패 응답은 캐시하지 않는다. 표시용 `pr checks` 의 진행 중 응답(종료 코드 8)은 캐시한다.
GraphQL 은 인자에 직접 쓴 query 만 캐시한다. mutation 이거나 query 파일·stdin 처럼 읽기 여부를
확인할 수 없는 호출은 매번 실행한다. merge, create, comment, update-branch 등 쓰기는 캐시하지 않는다.
쓰기를 시도하면 해당 저장소의 캐시 전체를 비운다. PR 조회뿐 아니라 목록과 배포 조회도 새로 읽기 위해서다.
다른 도구가 바꾼 표시용 메타데이터는 TTL 이 지난 뒤 반영된다.

다른 세션 PR 연결(`scripts/board/board-follow.ts`)은 루프 틱마다 `git fetch` 로 기준 브랜치를 받고, 새 머지 커밋이 있는 틱에만 `gh pr list --state merged` 한 번을 부른다. 목록에는 커밋 제목을 넣지 않는다. rebase 머지인지 보려면 그 PR 만 `gh pr view <번호> --json commits` 로 제목을 읽는다. 목록에 없는 머지 커밋만 PR 마다 `gh pr view` 한다. 바꾼 파일은 로컬 git 으로 읽는다.
배포 뒤 확인(`scripts/lib/advance/step-checks.ts`)은 기다리는 PR 의 배포를 보기 전까지 정의마다 틱마다 `gh pr view` 한 번(공유 캐시)과 배포 판정의 `gh run list` 를 부른다. 배포를 본 뒤의 확인 명령은 코디네이터가 적은 명령을 그대로 실행해 캐시 밖이고, 정의마다 60초에 한 번, 30분까지로 묶는다.

## 판정 조회

머지 큐와 CI 루프의 판정 읽기(체크 스냅샷, HEAD, mergeable, mergeStateStatus, 브랜치 비교·필수 규칙·리뷰 스레드, ready)는 표시 캐시를 쓰지 않거나 HEAD 별 스냅샷으로 짧게(진행 중이거나 비었으면 60초, 모두 끝났으면 300초) 공유한다. 실패로 멈추기 전, 대기 한도를 넘기기 전, 머지 직전에는 응답을 새로 읽는다. 분류와 규칙은 `scripts/lib/github/gh-budget.ts` 와 `scripts/lib/github/gh.ts` 의 `currentChecks` 머리 주석이 소유한다. 미해결 스레드 명령에도 `ORCH_GH_CACHE=0` 을 넘긴다.

- `ORCH_GH_CACHE=0`: 캐시를 끈다.
- `ORCH_GH_CACHE_TTL_SECONDS`: 읽기 조회의 TTL 을 초 단위로 바꾼다. `0` 은 끄기다.
- `ORCH_DIR`: 기존 orch 경로 규칙대로 캐시와 기록의 루트를 바꾼다.

응답 파일은 소유자만 읽고 쓸 수 있게 만들고 기록에는 인자·응답·인증값을 남기지 않는다. 캐시 폴더를 쓸 수 없으면 gh 를 직접 실행한다.

## 폴링과 측정

상주 루프는 gh 실행 시간 초과나 DNS·연결·전송 시간 초과를 확인한 뒤 같은 틱의 gh 호출을 건너뛴다.
HTTP 오류 응답은 기존 실패 처리로 이어진다. 보드 동기화와 정리 자식도 그 틱의 실패를 공유한다.
다음 틱은 캐시 규칙에 따라 평소처럼 다시 조회한다.

`finish-pr --poll-interval` 기본값은 60초다. 배포 대기는 60, 120, 240, 최대 300초로 늘린다.
명시한 간격이 60초보다 짧으면 그 값을 따른다. 머지 큐의 CI 대기도 같은 방식으로 늘리며,
기존 대기 시간 제한이 먼저 오면 남은 시간만 기다린다.

호출마다 `state/gh/logs/YYYY-MM-DD.jsonl` 에 UTC 날짜별로 줄을 더한다.
각 줄의 `time`, `command`, `durationMs`, `cacheHit` 는 시각, 명령 종류, 잠금 대기를 포함한 시간, 캐시 적중 여부다.
캐시 적중 줄은 실제 gh 프로세스를 띄우지 않은 조회다. 정리 작업은 `cleanup.gh_log_days` 기준으로 지난 기록을 옮긴다.

```bash
orch doctor gh-usage --repo "$REPO"
```

첫 줄 `GH-USAGE last-hour` 는 최근 한 시간의 실제 호출과 캐시 적중 횟수다.
둘째 줄 `GH-USAGE last-day` 는 최근 24시간의 실제 호출, 캐시 적중 횟수와 비율, `pr list` 실제 호출과 적중률을 보인다.
적중률은 기록된 호출 시도 중 캐시에서 응답한 비율이다. 조회 기록이 없으면 0% 로 보인다.
실측을 비교할 때는 같은 PR, 같은 시간, 같은 동시 프로세스 조건을 쓴다. 재현하지 못하면 테스트에서 센 호출 수임을 밝힌다.
