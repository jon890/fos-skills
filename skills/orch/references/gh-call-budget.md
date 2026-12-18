# gh 호출 예산

자동 조회로 GitHub 서버에 주는 부하를 줄이기 위한 규칙이다. 코디네이터와 worker 가 직접 CI 를 기다릴 때는
`orch queue gate "$PR" --wait` 를 쓴다. `gh run watch` 도 `--interval 60` 이상을 준다.

## 공유 캐시

orch 의 gh 실행은 `scripts/lib/github/gh.ts` 를 거친다. PR 과 이슈 조회는 그 위의 GitHub 포트(`lib/github/port.ts`)가 같은 인자로 이 함수를 부르므로 캐시와 예산 규칙이 그대로 적용된다. 같은 인자의 읽기 조회 결과를 orch 작업 폴더의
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
호출마다 head 와 base 가 일치하는 행에서 요청한 개수와 필드만 돌려준다. 목록이 한도에 이르러 필요한 결과가 부족하면 원래 조건으로 다시 조회한다.
마이그레이션에 쓰는 변경 파일 목록과 `--state all` 로 진행 중인 PR 까지 함께 읽는 조회는 각각 기존 인자로 조회한다.

최근 머지를 찾는 보드와 worker 감시 조회는 일반 목록 TTL 을 적용한다. 라우팅 기록은 같은 브랜치에 새 작업이 시작되면 종료 PR 목록을 새로 읽는다. 이전 작업의 PR 만 끝났으면 일반 목록 TTL 을 적용한다. 기록하기 전에는 PR 번호로 현재 상태를 확인한다.
worker 를 띄우기 직전의 `orch board auto-check`, 머지 직후의 후속 PR 조회와 마지막 PR 판정, 삭제할 브랜치의 열린 PR 보호 조건은 GitHub 에서 새로 읽는다.
캐시를 끈 열린 PR 목록 조회(정리의 열린 head와 base, 인계 정리, 원격 브랜치 정리, 자동 진행)가 상주 루프 틱 안에서 불리면, 그 틱이 시작한 뒤에 받은 열린 PR 공유 목록을 쓴다.
그런 목록이 없으면 공유 목록을 한 번 새로 받아 캐시에 넣고, 같은 틱의 다른 조회와 그 틱이 기다리는 정리와 보드 자식이 나눠 쓴다.
틱 시작 시각은 틱 표시 폴더에 적고 `lib/github/gh-tick.ts` 의 `ghTickStart` 가 읽는다. 판정은 `lib/github/gh-open-prs.ts` 의 `openPrSnapshotUse` 와 `lib/github/gh-budget.ts` 의 `entryUsable` 이 소유한다.
틱 밖(머지 큐의 base 확인, 직접 실행한 정리와 세션 마무리)에서는 지금처럼 원래 인자로 새로 읽는다.
2026-12-14 기록에서 정리 한 번마다 실제 `pr list` 가 3~10건이었고 그중 3건이 이 조회다. 두 저장소 하루 약 314번의 정리에서 650~940건을 줄이는 것으로 추정한다.

비공개 낱말 검사(worker 훅, 머지 전 검사, doctor)의 저장소 공개 여부는 이 캐시와 따로 머신 폴더의 `repo-visibility.json` 에 저장소마다 1시간(읽지 못한 결과는 10분) 기억한다.
훅 사본은 `scripts/lib/github/gh.ts` 를 쓰지 못해 gh 를 직접 부르므로, 같은 저장소의 연속 커밋이 커밋마다 묻지 않게 하려는 것이다. 목록이 비었으면 묻지 않는다.

실패 응답은 캐시하지 않는다. 표시용 `pr checks` 의 진행 중 응답(종료 코드 8)은 캐시한다.
GraphQL 은 인자에 직접 쓴 query 만 캐시한다. mutation 이거나 query 파일·stdin 처럼 읽기 여부를
확인할 수 없는 호출은 매번 실행한다. merge, create, comment, update-branch 등 쓰기는 캐시하지 않는다.
쓰기를 시도하면 해당 저장소의 캐시 전체를 비운다. PR 조회뿐 아니라 목록과 배포 조회도 새로 읽기 위해서다.
다른 도구가 바꾼 표시용 메타데이터는 TTL 이 지난 뒤 반영된다.

다른 세션 PR 연결(`scripts/board/board-follow.ts`)은 루프 틱마다 `git fetch` 로 기준 브랜치를 받고, 새 머지 커밋이 있는 틱에만 `gh pr list --state merged` 한 번을 부른다. 목록에는 커밋 제목을 넣지 않는다. rebase 머지인지 보려면 그 PR 만 `gh pr view <번호> --json commits` 로 제목을 읽는다. 목록에 없는 머지 커밋만 PR 마다 `gh pr view` 한다. 바꾼 파일은 로컬 git 으로 읽는다.
배포 뒤 확인(`scripts/lib/advance/step-checks.ts`)은 기다리는 PR 의 배포를 보기 전까지 정의마다 틱마다 `gh pr view` 한 번(공유 캐시)과 배포 판정의 `gh run list` 를 부른다. 배포를 본 뒤의 확인 명령은 코디네이터가 적은 명령을 그대로 실행해 캐시 밖이고, 정의마다 60초에 한 번, 30분까지로 묶는다.

상주 루프의 봇 리뷰 요청(`loop/steps/review-request.ts`)은 같은 HEAD 의 봇 리뷰 상태(리뷰 GraphQL)를 결과에 따라 다시 읽는다.
지금 HEAD 의 봇 영수증을 본 뒤로는 같은 HEAD 동안 읽지 않고, 이미 요청한 HEAD 는 `request_after_sec` 의 2배부터 확인할 때마다 2배씩 늘려 30분까지 간격을 둔다.
그 밖의 결과는 주기마다, 실패는 다음 틱에 다시 읽는다. HEAD 가 바뀌면 처음부터 기다린다. 다만 바뀐 HEAD 를 처음 본 틱에 필수 CI 가 이미 끝났으면 그 틱에 바로 읽고 요청한다. 필수 CI 를 읽지 못하면 기다린다. 머지 전 검사의 요청은 이 기록과 따로 지금처럼 읽는다.
2026-12-14 기록에서 이 조회가 하루 실제 호출 11,680건 가운데 1,981건(GraphQL)으로 가장 많았고, 그중 1,130건이 앞 틱과 같은 수로 이어진 틱(상태가 바뀌지 않은 PR)의 호출이었다. 그 호출의 대부분이 영수증 뒤나 요청 뒤였다면 하루 약 900건에서 1,100건이 준다고 추정한다.

## 판정 조회

머지 큐와 CI 루프의 판정 읽기(체크 스냅샷, HEAD, mergeable, mergeStateStatus, 브랜치 비교·필수 규칙·리뷰 스레드, ready)는 표시 캐시를 쓰지 않거나 HEAD 별 스냅샷으로 짧게(진행 중이거나 비었으면 60초, 모두 끝났으면 300초) 공유한다. 실패로 멈추기 전, 대기 한도를 넘기기 전, 머지 직전에는 응답을 새로 읽는다. 분류와 규칙은 `scripts/lib/github/gh-budget.ts` 와 `scripts/lib/github/gh.ts` 의 `currentChecks` 머리 주석이 소유한다. 미해결 스레드 명령에도 `ORCH_GH_CACHE=0` 을 넘긴다.

- `ORCH_GH_CACHE=0`: 캐시를 끈다.
- `ORCH_GH_CACHE_TTL_SECONDS`: 읽기 조회의 TTL 을 초 단위로 바꾼다. `0` 은 끄기다.
- `ORCH_DIR`: 기존 orch 경로 규칙대로 캐시와 기록의 루트를 바꾼다.

응답 파일은 소유자만 읽고 쓸 수 있게 만들고 기록에는 인자·응답·인증값을 남기지 않는다. 캐시 폴더를 쓸 수 없으면 gh 를 직접 실행한다.

## 한도 초과 공유 표시

한 호출이 GitHub API 한도 초과로 실패하면 orch 작업 폴더의 `state/gh/rate-limit.json` 에 인증 주체, 호스트, 자원(`graphql`, `core`, `search`)마다 초기화 시각을 적는다.
인증 주체는 `GH_TOKEN`, `GH_CONFIG_DIR` 같은 인증 환경 변수의 해시라, 다른 계정으로 바꾼 호출은 표시에 걸리지 않는다.
그 시각까지 같은 저장소의 orch 프로세스는 같은 인증 주체, 호스트, 자원의 gh 호출을 실행하지 않고 `RATE-LIMITED <ISO 시각>` 으로 시작하는 오류로 바로 끝낸다.
한도가 바닥난 뒤에도 루프, 머지 큐, 예약이 계속 불러 한도가 풀리자마자 다시 바닥나는 일을 막고, 부른 쪽에 다시 시도할 시각을 주려는 것이다.

- 캐시 적중은 표시가 있어도 그대로 돌려준다. GraphQL 한도가 바닥나도 REST(`core`) 조회는 부른다.
- 초기화 시각은 오류 헤더에서 읽고, 없으면 한도를 쓰지 않는 `gh api rate_limit` 로 읽는다. 둘 다 없으면 60초 뒤로 적고, 한 시간을 넘겨 적지 않는다.
- 처음 실패한 호출의 오류에도 첫 줄에 `RATE-LIMITED <ISO 시각>` 을 붙인다. `orch queue reserve` 는 이 줄을 `LOOKUP-FAIL` 바로 앞에 그대로 낸다.
- 머지 전 검사와 머지 큐는 이 시각을 한도 예외의 초기화 시각으로 받아 기존처럼 기다린다.
- `ORCH_GH_CACHE=0` 이면 캐시와 함께 이 표시도 쓰지 않는다.

판정과 파일 형식은 `scripts/lib/github/gh-rate-limit.ts` 머리 주석이 소유한다.

## 폴링과 측정

상주 루프는 gh 실행 시간 초과나 DNS·연결·전송 시간 초과를 확인한 뒤 같은 틱의 gh 호출을 건너뛴다.
HTTP 오류 응답은 기존 실패 처리로 이어진다. 보드 동기화와 정리 자식도 그 틱의 실패를 공유한다.
다음 틱은 캐시 규칙에 따라 평소처럼 다시 조회한다.

`finish-pr --poll-interval` 기본값은 60초다. 배포 대기는 60, 120, 240, 최대 300초로 늘린다.
명시한 간격이 60초보다 짧으면 그 값을 따른다. 머지 큐의 CI 대기도 같은 방식으로 늘리며,
기존 대기 시간 제한이 먼저 오면 남은 시간만 기다린다.

남은 GitHub 한도가 낮으면 자동 대기의 간격을 늘려 한도가 바닥나기 전에 호출을 줄인다.
GraphQL 과 REST(`core`) 가운데 남은 비율이 낮은 쪽이 50% 미만이면 2배, 20% 미만이면 4배다. 넉넉하면 지금 간격 그대로다.

- 늘리는 곳은 머지 전 검사(`queue gate --wait`)와 머지 큐의 CI 대기와 리뷰 대기 간격, 상주 루프의 느린 틱(정리, 보드 동기화) 주기(`pipeline.slow_sec`)다. 대기 시간 한도는 그대로라, 한도 안에서 조회 횟수만 준다.
- 남은 한도는 한도를 쓰지 않는 `gh api rate_limit` 로 읽고 `state/gh/budget.json` 에 인증 주체와 호스트마다 1분 동안 공유한다. 초기화 시각이 지났거나 읽지 못하면 지금 간격을 쓴다.
- 배수가 바뀔 때 `GH-SLOWDOWN` 한 줄로 알린다. 머지 전 검사와 머지 큐는 진행 줄에, 상주 루프는 `loop.log` 에 남는다.
- `ORCH_GH_CACHE=0` 이면 한도 초과 표시처럼 읽지 않는다. `slow_sec` 이 없어 한 틱에 모두 도는 루프는 늦추지 않는다.
- 2026-12-15 00시(KST) 한 시간에 GraphQL 이 5,000점 한도의 약 80% 였고, 주된 호출이 머지 전 검사와 머지 큐의 `pr view` 였다. 테스트에서 600초 동안 CI 를 기다리는 머지 전 검사의 체크 조회가 남은 한도 12% 일 때 33번에서 12번으로 줄었다.

판정과 파일 형식은 `scripts/lib/github/gh-rate-limit.ts` 의 "남은 한도로 늦추기" 머리 주석이 소유한다.

호출마다 `state/gh/logs/YYYY-MM-DD.jsonl` 에 UTC 날짜별로 줄을 더한다.
각 줄의 `time`, `command`, `durationMs`, `cacheHit` 는 시각, 명령 종류, 잠금 대기를 포함한 시간, 캐시 적중 여부다.
`caller` 는 부른 단계다. 상주 루프는 `loop <단계 함수 이름>`(예: `loop readOpenPrs`), orch 명령은 `queue merge`, `queue reserve`, `queue gate` 처럼 명령 이름이고, 그 명령이 띄운 자식도 같은 이름을 물려받는다. 둘 다 아니면 실행한 스크립트 파일 이름이다. 이름을 정하는 규칙은 `scripts/lib/github/gh-caller.ts` 가 소유한다.
`rateLimited` 는 한도 초과 공유 표시 때문에 실행하지 않은 호출에만 `true` 로 붙는다.
캐시 적중 줄과 `rateLimited` 줄은 실제 gh 프로세스를 띄우지 않은 조회다. 정리 작업은 `cleanup.gh_log_days` 기준으로 지난 기록을 옮긴다.

```bash
orch doctor gh-usage --repo "$REPO"
```

첫 줄 `GH-USAGE last-hour` 는 최근 한 시간의 실제 호출과 캐시 적중 횟수다.
둘째 줄 `GH-USAGE last-day` 는 최근 24시간의 실제 호출, 캐시 적중 횟수와 비율, `pr list` 실제 호출과 적중률을 보인다.
적중률은 기록된 호출 시도 중 캐시에서 응답한 비율이다. 조회 기록이 없으면 0% 로 보인다.
`rateLimited` 줄은 세지 않는다.
어느 단계가 많이 부르는지는 기록을 `caller` 로 묶어 본다.

```bash
jq -r 'select(.cacheHit == false and .rateLimited != true) | "\(.caller) \(.command)"' "$(orch paths root)/state/gh/logs/$(date -u +%F).jsonl" | sort | uniq -c | sort -rn | head
```
실측을 비교할 때는 같은 PR, 같은 시간, 같은 동시 프로세스 조건을 쓴다. 재현하지 못하면 테스트에서 센 호출 수임을 밝힌다.
