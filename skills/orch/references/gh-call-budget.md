# gh 호출 예산

자동 조회가 GitHub 에 주는 부하를 줄이는 규칙이다. 코디네이터와 worker 가 직접 CI 를 기다릴 때는
`orch queue gate "$PR" --wait` 를 쓴다. `gh run watch` 를 쓰면 `--interval 60` 이상을 준다.

## 공유 캐시

orch 의 gh 읽기 조회는 같은 저장소의 워크트리와 프로세스가 결과를 함께 쓴다. 다른 도구가 바꾼 값은 TTL 이 지난 뒤 보인다.
머지 판정에 쓰는 조회는 이 캐시를 쓰지 않거나 짧게만 쓴다. 분류와 규칙은 `scripts/lib/github/gh.ts` 와 `gh-budget.ts` 가 정한다.

| 조회 | 기본 TTL | 이유 |
| --- | --- | --- |
| 열린 PR 공유 스냅샷 | 60초 | 코디네이터와 worker 가 같은 목록에서 head 와 base 를 고른다 |
| 종료 PR 이 있는 `pr list --state merged/closed` 기록 조회 | 86400초 | 이미 찾은 과거 결과를 다시 읽는 횟수를 줄인다 |
| 종료 PR 이 없는 기록 조회 | 60초 | PR 이 끝나면 다음 조회에서 찾는다 |
| 표시·목록용 `pr view`, `pr list`, `pr checks`, `run list`, `run view` | 60초 | 같은 표시용 조회를 함께 쓴다 |
| 표시용 REST GET, GraphQL query | 60초 | 같은 API 조회가 겹치면 응답을 함께 쓴다 |
| 표시용 브랜치 규칙 GET | 300초 | 자주 바뀌지 않는 규칙을 함께 쓴다 |
| `repo view` | 300초 | 저장소 URL 은 PR 상태보다 드물게 바뀐다 |

쓰기는 그 PR 의 조회와 목록만 비운다. 머지처럼 브랜치를 옮기는 쓰기는 다른 PR 의 상태 조회도, 무엇을 바꾸는지 모르는 쓰기는 모두 비운다. 분류는 `gh-scope.ts` 가 정한다.

- 방금 바뀐 값을 읽어야 하면 `ORCH_GH_CACHE=0` 으로 끈다. TTL 은 `ORCH_GH_CACHE_TTL_SECONDS` 로 바꾼다.
- `RATE-LIMITED <ISO 시각>` 으로 시작하는 오류는 한도가 바닥난 것이다. 이 머신에서 같은 계정을 쓰는 orch 프로세스는 그 시각까지 그 자원의 gh 호출을 하지 않는다. 그 시각까지 기다린다.

## 폴링과 측정

남은 한도가 낮으면 머지 전 검사, 머지 큐의 대기, 상주 루프의 느린 틱이 스스로 간격을 늘리고 `GH-SLOWDOWN` 한 줄로 알린다. 대기 시간 한도는 그대로다.
남은 한도는 `gh api rate_limit` 과 실제 조회의 `X-RateLimit-*` 헤더를 함께 읽어 적은 쪽을 믿는다. `rate_limit` 만으로는 바닥난 것을 놓친 적이 있다. 헤더 조회는 한도를 1 쓰므로 같은 계정의 저장소들이 5분 동안 나눠 쓴다.

호출 수는 `orch doctor gh-usage` 로 본다. REST 호출은 기록의 `endpoint` 에 저장소 이름, 번호, 질의 값을 뺀 종류가 남는다. 어느 단계가 많이 부르는지는 기록을 `caller` 로 묶어 본다.

```bash
jq -r 'select(.cacheHit == false and .rateLimited != true) | "\(.caller) \(.command) \(.endpoint // "")"' "$(orch paths root)/state/gh/logs/$(date -u +%F).jsonl" | sort | uniq -c | sort -rn | head
```

실측을 비교할 때는 같은 PR, 같은 시간, 같은 동시 프로세스 조건을 쓴다. 재현하지 못하면 테스트에서 센 호출 수임을 밝힌다.
