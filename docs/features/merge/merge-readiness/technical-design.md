# orch 머지 판단 하나로 모으기 기술 설계

스펙: [spec.md](spec.md)

"이 PR 을 머지해도 되나" 의 조건을 표 하나에 모았다. 머지 전 검사, 머지 큐, 루프 자동 머지가 모두 이 표에 묻는다. 진행 상황을 보여 주는 명령도 필요한 조건만 골라 같은 표에 묻는다.
표는 `skills/orch/scripts/core/merge-readiness.ts` 의 `CONDITIONS` 다. 조건을 더하거나 빼거나 순서를 바꾸는 일은 이 표에서만 한다.

전에는 같은 질문에 세 곳이 따로 답했다. 조건 하나를 고치려면 세 곳의 코드를 함께 고쳐야 했고, 빠뜨리면 답이 어긋났다.
예를 들어 Draft 는 루프만 보았고, 충돌과 통합 테스트 기록은 머지 전 검사와 머지 큐만 보았다.

이 문서의 코드 경로는 따로 적지 않으면 `skills/orch/scripts/` 아래다.

## 이 문서에서 쓰는 말

- **머지 전 검사**: `orch queue gate` 명령이다. 머지하지 않고 막는 이유만 보여 준다. worker(PR 을 만드는 에이전트)가 준비됨을 알리기 전에 돌린다.
- **머지 큐**: `orch queue merge` 가 돌리는 프로세스다. PR 을 차례로 최신화하고 확인해 머지한다.
- **루프**: 백그라운드에서 계속 돌며 준비된 PR 을 머지 큐에 거는 프로세스다. 한 번 도는 것을 **틱** 이라 한다.
- **HEAD**: PR 브랜치의 마지막 커밋이다. **롤업** 은 GitHub 가 그 커밋의 CI 체크를 모아 돌려주는 목록이다.
- **snapshot**: PR 하나에 대해 읽은 값의 묶음이다. 체크 목록, 리뷰 스레드 수, 충돌 여부 같은 값이 든다.
- **단계**: 그 이유가 무엇을 막는지다. `ready` 는 준비됨을 알리는 것부터 막고, `merge` 는 실제 머지만 막는다.
- **범위**: 얼마나 볼지다. `light` 는 루프가 틱마다 보는 가벼운 조건이고, `full` 은 모든 조건이다.
- **영수증**: 리뷰 봇이 어느 커밋을 리뷰했는지 PR 에 남긴 기록이다.
- **독립 검증**: 구현한 담당자가 아닌 다른 담당자가 요구사항대로 동작하는지 확인하는 일이다. 통과한 뒤 base 가 PR 과 같은 파일을 바꾸면 원래 다시 검증해야 한다.
  - 설정을 켠 저장소는 정한 조건을 채우면 앞 통과를 그대로 인정한다. 이것을 "앞 통과를 이어 쓴다" 고 한다. base 를 먼저 합쳐야 인정하는 때도 있다.
- **계획 폴더**: PR 하나의 구현 계획을 적어 두는 임시 폴더다. base 에 남지 않게 PR 에서 지운 뒤 머지한다.
- **core 와 lib**: core 는 받은 값으로 판단만 하는 코드이고, lib 는 gh, git, 파일을 읽는 코드다([ADR-028](../../../adr/028-orch-core-layer.md)).

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 같은 답 | 조건을 표 하나에 둔다. 세 호출부는 `checkReadiness` 를 부르고 범위(`light`, `full`)만 고른다 |
| REQ2 두 단계 | 조건마다 단계(`ready`, `merge`)를 둔다. 머지 전 검사는 `ready` 이유로만 실패하고 `merge` 이유는 `HOLD` 로 알린다 |
| REQ3 Draft | `draft` 조건을 세 호출부에 모두 적용한다. 지금 보류 기준은 [Draft 보류 기술 설계](../merge-hold-draft/design.md)가 정한다 |
| REQ4 체크 없음 | 지금 HEAD 에 체크가 하나도 없으면 통과로 보지 않는다. `queue.allow_no_checks` 가 true 일 때만 통과다 |
| REQ5 리뷰 설정 없음 | `review` 조건의 하나(이유 이름 `review-config`)를 루프가 스스로 거는 머지(`ask.auto`)에만 적용한다. 기능 PR 인지는 보지 않는다 |
| REQ6 지금 커밋 | 값마다 읽은 시점의 HEAD 를 함께 둔다. 판단 대상과 다르면 다른 이유를 버리고 `head` 이유 하나만 낸다 |
| REQ7 고치는 중인 PR | `local` 조건이 이 PC 의 워크트리에서 PR 에 없는 변경을 찾는다 |

- **REQ1**: 체크가 통과했는지도 `core/checks.ts` 의 `judgeChecks` 하나가 정한다.
- **REQ3**: 예외를 두지 않으므로 "draft 로 CI 미루기" 옵션을 함께 없앴다([아래](#draft-로-ci-를-미루는-옵션-제거)).
- **REQ4**: 체크를 기다리는 코드(`waitChecks`)도 같은 함수를 써서 첫 체크가 나타날 때까지 기다린다. 머지 큐가 차례 PR 을 처음 볼 때는 예외다([체크 판단](#체크-판단)).
- **REQ6**: 루프의 PR 조회와 스레드 명령에서 gh 캐시를 끈다.

## 책임과 경계

```text
호출부: queue/gate.ts, queue/steps/, loop/steps/auto-merge.ts
  └─ lib/pr/merge-readiness.ts    gh, git, 보드, 설정을 읽어 snapshot 을 채운다(checkReadiness)
       └─ core/merge-readiness.ts  조건 표와 판단. 이유 목록이나 "더 읽을 값" 을 낸다
            ├─ core/checks.ts               체크 상태 판단(judgeChecks)
            ├─ core/auto-merge.ts           리뷰 판단(judgeReview), 마이그레이션 번호 판단
            └─ core/integration-evidence.ts 통합 테스트 기록 판단
```

호출부가 알아야 할 것은 `checkReadiness(대상, 질문)` 하나와 이유의 종류, 단계뿐이다. 조건이 몇 개인지, 무엇을 읽는지는 몰라도 된다.
`core/merge-readiness.ts` 를 지우면 조건 목록이 세 호출부에 다시 흩어진다. 이 파일을 따로 둔 이유다.

읽기와 판단은 snapshot 값에서 나뉜다. 값을 만드는 길이 실제로 여럿이기 때문이다.

- 머지 전 검사와 머지 큐는 gh 와 git 을 직접 읽는다.
- 루프는 틱에서 이미 읽은 값(열린 PR 목록, 롤업, 보드)과 자기 읽기 함수를 넘긴다.
- 테스트는 값을 직접 만든다.

lib 는 조건을 더하거나 빼지 않고 표를 따로 돌지 않는다. 호출부에 남은 일은 아래와 같다.

- 머지 큐: 이유의 종류를 머지 큐의 동작(충돌 처리, worker 알림, 일반 보류)으로 옮긴다(`holdWith`).
- 루프: 대상 고르기, 이미 건 HEAD 기록, 마이그레이션 순서, 큐 띄우기, 알림.

### 호출부가 묻는 자리

머지 큐는 PR 하나를 처리하는 동안 여러 번 묻는다. 표의 머지 큐 줄은 처리하는 순서로 적었다.

| 묻는 자리 | 범위와 옵션 |
| --- | --- |
| `orch queue gate` | `full`. `--wait` 를 주면 체크를 먼저 기다린다 |
| 머지 큐: 차례 시작 | `full`, 조건은 `draft`, `verification`, `local` 만. `mergesBase` 를 준다 |
| 머지 큐: base 합치기 바로 앞 | `full`, 조건은 `local` 만 |
| 머지 큐: 앞 독립 검증을 이어 쓸지 볼 때 | `full`, 조건은 `verification` 만. `mergesBase` 를 준다 |
| 머지 큐: 체크 대기가 실패한 뒤 | `full`, `ci` 조건은 뺀다. `mergesBase` 를 준다 |
| 머지 큐: 체크를 모두 통과한 뒤 | `full` |
| 머지 큐: `before-merge` 까지 마친 머지 직전 | `full`, 조건은 `ci`, `migration`, `plan`, `review`, `public`, `verification` 만. 체크는 캐시 없이 읽는다(`fresh`) |
| 머지 큐: 머지 명령 바로 앞 | `full`, 조건은 `draft`, `verification`, `local` 만 |
| `orch queue batch-check` | `full`, `batchMember`. PR 마다 한 번 묻는다 |
| 묶어서 머지: 구성 PR 을 맡을 때, 합치기 전, 머지 직전 | `full`, `batchMember`. 머지 직전에는 체크를 캐시 없이 읽는다(`fresh`) |
| 묶어서 머지: 묶음 PR 의 체크를 기다린 뒤, 구성 PR 을 다시 읽은 머지 직전 | `full`, 조건은 `ci`, `conflict` 만(`BATCH_PR_ASK`). 머지 직전에만 `fresh` 다 |
| 루프 자동 머지 | `light`, `auto`, 첫 이유에서 멈춤(`stopAtFirst`), `migration` 조건은 뺀다 |

- **`orch queue gate --wait`**: 이미 충돌했으면 기다리지 않고 바로 실패한다. 체크 대기가 실패하면 `ci` 를 빼고 물어 다른 이유도 함께 낸다. 봇 리뷰도 기다린다.
  - 묶기를 켠 저장소의 Draft 면 `ci` 도 물어 [돌지 않은 CI](#체크-판단)를 `HOLD` 로 낸다. 다른 체크가 아직 돌면 끝날 때까지 이어 기다린다.
- **차례 시작**: base 최신화와 체크 대기 전에 빨리 멈추려고 묻는다.
- **base 합치기 바로 앞**: 차례를 시작한 뒤 체크를 기다리는 사이에 생긴 로컬 변경을 본다. 충돌한 계약 파일을 자동으로 합칠 때도 명령을 부르기 전과 push 바로 앞에서 본다.
- **앞 독립 검증을 이어 쓸지 볼 때**: `queue.verification_carry_over` 를 켠 저장소에서만 묻는다.
- **체크 대기가 실패한 뒤**: 체크 이유는 대기가 낸 것을 쓴다.
- **머지 직전**: 캐시 없이 읽은 체크에 HEAD 가 붙어 있어 HEAD 변경도 함께 걸린다. 원격 브랜치 HEAD 를 대조하는 일은 머지 큐에 남는다.
- **머지 명령 바로 앞**: 중단 요청과 큐 잠금을 확인하는 자리에서 Draft 여부와 기준 브랜치를 함께 다시 읽는다. 그 뒤 검증 기록이 판정할 때와 같은지 잠금 안에서 대조하고 머지한다([독립 검증 설계](../verify-before-merge/design.md#머지-경로와-판정-자리)).
- **루프 자동 머지**: 틱이 읽은 값과 루프의 읽기 함수는 `known` 으로 넘긴다.

이 밖에 `orch verification`, 루프의 검증 알림, 보드 PR 줄이 필요한 조건만 골라 묻는다.

`finish-pr.ts`(머지된 PR 의 마무리)는 머지 전 조건을 보지 않는다(DECISION8).

## 인터페이스와 데이터

### 질문과 답

`checkReadiness(target, ask, read)` 가 이유 목록을 돌려준다. 타입은 `core/merge-readiness.ts` 와 `lib/pr/merge-readiness.ts` 에 있다.

질문(`ask`)에 줄 수 있는 것은 아래와 같다.

| 값 | 뜻 |
| --- | --- |
| `scope` | `light` 나 `full` |
| `auto` | 루프가 사람 지시 없이 머지를 걸 때만 준다. 이 HEAD 를 이미 걸었는지와, base 합치기 요청 한도로 보류했는지를 담는다 |
| `only`, `skip` | 이 종류의 조건만 보거나 뺀다 |
| `stopAtFirst` | 첫 이유에서 멈추고 뒤 조건의 값은 읽지 않는다 |
| `fresh` | 체크를 HEAD 별 공유 캐시 없이 읽는다 |
| `mergesBase` | 부르는 쪽이 기준 브랜치를 합친 뒤 다시 묻는다는 뜻이다. 합치기만 남은 독립 검증을 막지 않는다 |
| `declinedBot` | 반영하지 않기로 결정한 리뷰 봇의 지적 |
| `reviewCapAck` | 재리뷰 횟수가 상한에 이르렀고 무거운 지적이 남은 PR 을 넘기는 이유. 이 차단은 9번 `review` 조건이 낸다 |
| `requireQuotaConfirmation` | 리뷰 계정의 사용 한도로 리뷰가 없을 때, 코디네이터의 확인 댓글을 요구한다. 머지 큐가 준다 |
| `allowLocal` | 코디네이터가 확인하고 넘기기로 한 로컬 변경 |
| `batchMember` | 한 번의 CI 로 묶어 머지할 PR 로 묻는다. 맡긴 HEAD 를 담는다. 아래에 달라지는 조건을 적는다 |

`batchMember` 를 주면 세 가지만 달라진다. 주지 않으면 판단이 그대로다([묶음 머지 설계](../batch-merge/design.md)).

- `draft`: HEAD 가 맡긴 HEAD 와 같으면 Draft 도 넘긴다.
- `ci`: 실패한 체크만 막는다. 없거나 건너뛰었거나 도는 중인 체크는 넘긴다.
- `verification`: 앞 독립 검증을 이어 쓰지 않는다.

묶음 PR 에는 `BATCH_PR_ASK`(`ci`, `conflict` 만)로 묻는다. 체크 규칙은 다른 PR 과 같다.

답에 드는 것은 아래와 같다.

- **`reasons`**: 막는 이유의 목록이다. 이유마다 `kind`(조건의 종류), `code`(더 잘게 나눈 이름), `stage`, 문구가 있다.
  - 호출부와 테스트는 문구가 아니라 `kind` 와 `code` 로 나눈다.
  - `text` 는 머지 전 검사와 머지 큐가 내는 문구이고, `wait` 는 루프의 대기 문구다. 두 문구를 조건 옆에 함께 둔다.
  - `next` 는 이 이유를 푸는 다음 할 일이다.
- **`notes`**: 막지 않고 보이기만 하는 줄이다. 통합 테스트 생략이 그 예다.
- **`summary`**: 큐 로그의 `fails=0 threads=0 mergeable=MERGEABLE` 이다.
- **`basis`**: 리뷰를 통과로 본 근거다. 루프가 `AUTO-MERGE-BASIS` 로 남긴다.

지켜야 할 규칙은 아래와 같다.

- 대상 HEAD 는 호출부가 정해 넘긴다. 머지 큐는 PR 을 읽을 때의 HEAD, 루프는 그 틱의 열린 PR 목록에 있는 HEAD 다. 이미 머지됐거나 닫힌 PR 은 호출부가 먼저 처리한다.
- `blocksReady` 는 `ready` 단계 이유가 있는지, `blocksMerge` 는 이유가 하나라도 있는지를 본다. `merge` 단계에서는 `ready` 이유도 모두 막는다.
- `fresh` 는 머지 큐의 머지 직전 확인과 `waitChecks` 의 마지막 재확인이 반드시 켠다. 같은 HEAD 에서 체크만 다시 돌렸을 때, 캐시에 남은 완료 결과로 머지하지 않게 한다.
- `known` 의 값은 이미 읽은 값이거나 그 값을 읽는 함수다. 함수는 core 가 그 값을 달라고 할 때만 불린다.
- `allowFail`, `required`, `threadsCmd` 는 머지 큐 옵션에서 온다(스펙 DECISION10). 루프는 `allowFail` 을 주지 않는다.
- `nap` 은 재시도 사이에 기다리는 함수다. 머지 큐의 `MERGE_QUEUE_SLEEP_SCALE` 을 따른다.

### 판단과 읽기가 만나는 방식

조건을 도는 코드는 core 한 곳에만 둔다.

1. core 는 조건을 순서대로 보다가 snapshot 에 없는 값을 만나면 그 이름을 `need` 로 돌려준다. `stopAtFirst` 면 지금 조건에 필요한 값만, 아니면 범위 안의 모든 조건에 필요한 값을 돌려준다.
2. lib 는 `need` 가운데 읽는 순서(`READ_ORDER`)가 가장 앞인 값 하나를 읽어 snapshot 에 채우고 다시 묻는다.
3. `need` 가 빌 때까지 되풀이한다.

범위, `auto`, `only`, `skip`, 조회 실패의 단계 같은 규칙은 lib 에 다시 쓰지 않는다. 값을 하나씩 읽으므로, 앞 값에 따라 필요해지는 값(영수증, base 마이그레이션)도 제때 읽힌다.

### snapshot

값마다 `ok: true` 와 값, 또는 `ok: false` 와 오류 문구를 담는다. 읽은 시점의 HEAD 를 알면 `head` 도 함께 둔다.
"범위" 는 그 값을 쓰는 조건의 범위다.

**CI 와 리뷰**

| 값 | 내용 | 읽는 때와 곳 | 범위 |
| --- | --- | --- | --- |
| `checks` | 지금 HEAD 의 롤업 행 | GitHub API. HEAD 별 공유 캐시를 쓰고 `fresh` 면 쓰지 않는다. 루프는 틱의 롤업을 넘긴다 | light |
| `labels` | PR 의 라벨 이름 | 캐시 없이 읽는다. 라벨을 보는 설정이 있을 때만 읽는다(아래) | light |
| `threads` | 미해결 리뷰 스레드 수 | 스레드 명령 | light |
| `reviewRollup` | 리뷰 체크를 볼 롤업 | 캐시 없이 읽는다. 리뷰 설정이 있을 때만 읽는다 | light |
| `author` | PR 을 연 계정의 이름과 봇인지 | `queue.auto_review.skip_authors` 가 있고 리뷰 체크마다 건너뜀을 인정할 수 있을 때만 | light |
| `foreignCommits` | PR 을 연 봇의 것이 아닌 커밋과 그 까닭. 없으면 null | GitHub REST 와 git(`lib/queue/bot-commits.ts`). `author` 가 `skip_authors` 의 봇일 때만 | light |
| `reviewQuota` | 리뷰 계정의 사용 한도로 실패한 리뷰 체크 이름 | 실패한 리뷰 체크의 실행 요약, 없으면 job 로그 | light |
| `inheritedReviewQuota` | 이 PR 의 앞 상태에서 확인한, 아직 풀리지 않은 한도 | 지금 HEAD 에 리뷰 상태가 없을 때 | light |
| `reviewQuotaConfirmed` | 쓰기 권한이 있는 사람이 지금 HEAD 에 확인 댓글을 남겼는지 | `requireQuotaConfirmation` 일 때 PR 댓글 | light |
| `receipts` | 믿는 봇의 영수증 목록이나 봇이 거절한 이유 | `lib/review/review-bot.ts`. 리뷰 체크가 이미 성공했고 넘긴 지적(`declinedBot`)이 없으면 읽지 않는다 | light |

- `labels` 를 읽는 때는 둘이다. `queue.required_rules` 에 `when.label` 이 있을 때와, 앞 독립 검증을 이어 쓸지 보는데 설정에 다시 검증할 라벨이 있을 때다.
- `foreignCommits` 는 같은 HEAD 면 한 실행에서 다시 읽지 않는다. 읽지 못한 결과는 기억하지 않아 다음 확인 때 다시 읽는다.
- `reviewQuota` 의 한도 문구는 core 의 `REVIEW_QUOTA_PHRASES` 다. 읽지 못한 체크는 한도로 보지 않고 실패 그대로 둔다.

**파일과 충돌**

| 값 | 내용 | 읽는 때와 곳 | 범위 |
| --- | --- | --- | --- |
| `mergeable` | `MERGEABLE`, `CONFLICTING`, 그 밖 | GitHub API. `UNKNOWN` 이면 20초 간격으로 네 번까지 다시 읽는다 | full |
| `files` | 이 PR 이 더한 파일 경로 | GitHub API. 마이그레이션 폴더 설정이 있을 때만 | light |
| `baseMigrations` | base 의 마이그레이션 파일 경로 | git. 이 PR 이 더한 마이그레이션이 있을 때만 | light |
| `vacatedPaths` | 이 PR 이 지우거나 옮겨 base 에서 없어지는 경로 | GitHub API. `migrations.out_of_order` 가 `true` 이고 base 에 같은 번호의 다른 파일이 있을 때만 | light |
| `integrationFiles` | 바뀐 파일(이름을 바꾼 파일은 옛 경로도) | GitHub API. 이 값을 쓰는 규칙이 있을 때만(아래) | 쓰는 조건을 따른다 |
| `newPlanDirs` | PR 이 base 에 새로 더하는 계획 폴더 | 바뀐 파일과 base 의 폴더 목록 | full |
| `publicMerge` | 공개 지식 경로를 최신 base 와 합친 결과의 검사 | git. 공개 지식 경로를 바꾼 PR 만 | light |

- 바뀐 파일을 볼 때 GitHub 가 돌려주는 목록은 3000개에서 잘린다. 그 개수에 이르면 `git diff` 로 전체를 구하고, 구하지 못하면 통과시키지 않는다.
- `integrationFiles` 는 통합 테스트 규칙, 필수 체크 규칙의 `when.paths`, 공개 지식 검사가 함께 쓴다. 필수 체크 규칙은 라벨이 맞거나 라벨 조건이 없는 규칙에 `paths` 가 있을 때만 읽는다.

**글, 보드, 로컬**

| 값 | 내용 | 읽는 때와 곳 | 범위 |
| --- | --- | --- | --- |
| `body` | PR 본문 | 캐시 없이 읽는다 | full. 이슈를 연결한 PR 이면 light |
| `acceptedCommits` | 통합 테스트 기록의 커밋 가운데 지금 HEAD 로 인정되는 것 | 확인이 필요한 커밋만 git 으로 본다 | full |
| `privateWords` | 본문, 댓글, 리뷰에서 비공개 낱말을 찾은 위치와 읽지 못한 곳 | GitHub API. 낱말 목록이 비었거나 비공개 저장소면 읽지 않는다 | full |
| `boardItems` | 보드 항목 목록 | 보드 파일. 이 PR 에 연결된 이슈를 찾는 데 쓴다 | light |
| `issueLink` | 연결된 이슈와, 연결한 시각, PR 을 만든 시각 | 이슈 기록과 GitHub API. 이슈가 연결된 PR 만 | light |
| `verification` | 이 브랜치의 독립 검증 기록. 없으면 null | 상태 파일(`lib/verification/store.ts`) | light |
| `verificationCommit` | 통과한 검증이 지금 HEAD 와 기준 브랜치에서도 유효한지 | git(`lib/verification/commit.ts`). 통과한 검증이 있을 때만 | light |
| `localWork` | PR 브랜치를 연 워크트리에만 있는 커밋 수와 바뀐 파일 수 | 로컬 git(`lib/pr/local-work.ts`). GitHub 는 조회하지 않는다 | light |

- `verificationCommit` 에는 통과가 아직 유효하지 않을 때 다시 검증해야 하는 이유가 든다.
  - 앞 통과를 이어 쓸 수 있으면 대신, 겹친 파일과 기준 브랜치를 먼저 합쳐야 하는지가 든다(`queue.verification_carry_over` 를 켠 저장소만).
- `localWork` 는 그런 워크트리가 없거나 다른 저장소에서 온 PR 이면 null 이다.

**읽지 못했을 때**

- `ok: false` 는 조회 실패다. 그 값을 쓰는 조건이 범위에 있으면 값 하나에 `lookup` 이유가 한 번 나온다. 자리와 단계는 그 값을 쓰는 조건 가운데 출력 순서가 가장 앞인 조건을 따른다(스펙 DECISION11).
- 읽는 방법을 모르는 값 이름을 core 가 달라고 하면 lib 는 `ok: false` 를 채운다. 빠뜨린 값이 통과로 읽히지 않는다.
- 보드 파일이 없으면 빈 목록으로 보고, 파일을 읽지 못하면 `ok: false` 로 알린다.
- `checkReadiness` 는 이유의 글 칸, 알림 문구, 리뷰 통과 근거의 비공개 낱말을 돌려주기 직전에 가린다(`mask`).
  - 이유에서는 `code`, `kind`, `stage` 만 그대로 두고 나머지 칸(`text`, `wait`, `next`)을 모두 가린다. 부르는 쪽은 이 세 칸으로만 판정을 정한다.
  - `snapshot` 은 판정에 쓰는 원문이다. 여기서 꺼낸 글을 출력하는 쪽이 직접 가린다.

**HEAD 가 바뀌었을 때**

`head` 가 판단 대상과 다른 값이 하나라도 있으면 core 는 다른 이유를 모두 버리고 `head` 이유 하나만 돌려준다(REQ6). 옛 HEAD 로 읽은 충돌이나 스레드 때문에 큐에서 빼거나 worker 에게 알리지 않게 한다.

머지 큐는 그 뒤 새 커밋이 worker 나 사람의 것인지 보고, 그렇다면 다시 판정하지 않고 보류한다([읽지 않은 커밋 설계](../unread-commits/design.md)).

**리뷰 봇의 답**

- `receipts` 에는 영수증 목록, 봇이 남긴 거절(지적, 미해결 줄 댓글), 리뷰 계정의 사용 한도, 조회 실패 가운데 하나가 든다.
  - 거절은 `ok: true` 의 값이고 `review` 이유가 된다. 조회 실패는 `ok: false` 에 `wait` 를 함께 두어 루프에서 대기 줄로 남는다.
- 명령줄에 반영하지 않을 지적을 지정하면, 영수증을 고르기 전에 그 지적에 대한 결정 질문을 조회한다. 질문과 회신은 GitHub 댓글이 아니라, Orca(worker 터미널을 관리하는 도구)의 Run 에 남는 에이전트 사이의 메시지다.
  - 질문에 PR 과 지적 ID 가 적혀 있어야 하고, 같은 메시지 스레드에서 코디네이터의 Run 이나 터미널이 보낸 최신 회신이 `반영하지 않음` 이어야 한다. 그 지적만 막는 목록에서 뺀다.
  - 머지 큐는 머지 직전에 다시 확인한다. 머지가 확인되면 지적과 질문, 회신 ID 를 큐 로그에 쓴다.
- 본문이 빈 `COMMENTED` 리뷰는, 그 리뷰에 속한 댓글을 모두 확인해 막는 지적이 빠졌다면 별도의 지적으로 세지 않는다. 리뷰 본문, 변경 요청 상태, 다른 미해결 지적은 각각 검사한다.

### 조건 표

"평가" 는 core 가 조건을 보는 순서다. 대체로 읽는 비용이 낮은 조건부터 두어, `stopAtFirst` 로 물으면 앞 조건에 걸린 PR 은 뒤 값을 읽지 않는다.
독립 검증과 로컬 변경은 예외로 "이미 건 HEAD" 보다 먼저 본다. 그 이유에 가려지면 검증을 기다리는지, 로컬 변경이 남았는지 알 수 없어서다.

"출력" 은 이유를 내는 순서다. 머지 전 검사의 이유 줄과 머지 큐의 `STOP` 문구가 이 순서로 나온다. 번호는 1 부터 이어지지 않고 9, 10, 11 이 비어 있다. 빠진 조건은 없다.

| 평가 | 출력 | 종류(`kind`) | 막는 때 | 단계 | 범위 |
| --- | --- | --- | --- | --- | --- |
| 1 | 1 | `draft` | Draft PR 이다 | merge | light |
| 2 | 2 | `ci` | 체크가 실패했거나, 끝나지 않았거나, 하나도 없다 | ready. 묶기를 켠 저장소의 Draft 에서 돌지 않은 CI 는 merge | light |
| 3 | 17 | `verification` | 독립 검증을 요청했는데 지금 HEAD 와 base 에서 유효한 통과가 없다 | merge | light |
| 4 | 19 | `verification-choice` | 독립 검증이 필요한지 worker 가 아직 고르지 않았다 | merge | light, 루프만 |
| 5 | 18 | `local` | 이 PC 의 워크트리에 PR 에 없는 변경이 있다 | ready | light |
| 6 | 12 | `attempted` | 루프가 이미 건 HEAD 이거나, base 합치기 요청 한도로 보류한 HEAD 다 | merge | light, 루프만 |
| 7 | 13 | `review` | 리뷰 설정이 없다(`review-config`) | merge | light, 루프만 |
| 8 | 3 | `threads` | 미해결 리뷰 스레드가 있다 | ready | light |
| 9 | 5 | `review` | 지금 HEAD 에 인정할 리뷰가 없다. 큐가 읽지 않은 커밋으로 보류한 PR 이면 `review-unread` 다 | ready. Draft PR 이면 merge | light |
| 10 | 7 | `migration` | 마이그레이션 번호가 base 의 번호 이하다. `migrations.out_of_order` 가 `true` 면 base 에 같은 번호가 있다 | ready | light. 루프는 묻지 않는다(DECISION5) |
| 11 | 4 | `conflict`, `mergeable` | base 와 충돌하거나, 충돌하는지 알 수 없다 | ready | full |
| 12 | 6 | `evidence` | 통합 테스트 기록이 없거나 맞지 않는다 | ready | full |
| 13 | 8 | `private` | 비공개 낱말이 있다 | ready | full |
| 14 | 14 | `plan` | PR 이 계획 폴더를 새로 더한다 | ready | full |
| 15 | 15 | `issue` | 연결한 이슈의 링크가 본문에 없거나, 이슈를 닫는 낱말로 가리킨다 | ready | light |
| 16 | 16 | `public` | 공개 지식 검사를 어겼거나 검사하지 못했다 | ready | light |

문구와 `code` 는 표의 코드가 갖는다. 루프의 대기 문구는 [아래](#루프의-대기-문구)에 있다.

HEAD 변경(`head`)은 표의 조건이 아니다. 값이 snapshot 에 들어올 때마다 core 가 먼저 보고, 다르면 조건을 더 보지 않는다.

**리뷰 조건**

- 리뷰 설정이 없으면 9번은 보지 않고, 루프만 7번에 걸린다. 반영하지 않을 지적(`declinedBot`)을 넘겼으면 설정이 없어도 9번을 본다. 7번은 스레드를 조회하기 전에 본다(DECISION11).
- `queue.auto_review.skip_authors` 의 봇이 열고 그 봇의 커밋만 있는 PR 은 리뷰 체크가 `SKIPPED` 여도 통과한다. 리뷰 workflow 가 봇 PR 을 일부러 건너뛰는 저장소용이다.
  - 체크마다 건너뛴 실행을 빼고 가장 늦게 시작한 실행으로 본다. 남은 실행이 없거나 성공이면 인정한다. 앞서 실패했거나 도는 리뷰를 뒤의 건너뜀이 가리지 않게 하려는 것이다.
  - 실패, 취소, 도는 중, 없는 체크는 그대로 막는다. 다른 조건도 그대로 본다.
  - 봇 이름은 `botLogin` 으로 다듬어 비교하고, 계정 종류가 봇일 때만 인정한다. 이름만 같은 사람 계정이 통과하지 않게 하려는 것이다.
  - 봇의 커밋인지는 [읽지 않은 커밋 설계](../unread-commits/design.md)의 규칙으로 본다. 기준 브랜치만 합친 커밋은 내용이 git 의 자동 합치기와 같으면 세지 않는다.
  - 다른 커밋이 섞였으면 건너뜀을 인정하지 않고 지금 HEAD 의 리뷰를 기다린다(스펙 DECISION17). 이유에 "봇이 아닌 커밋이 있어 리뷰가 필요하다" 와 커밋 앞자리가 든다.
    - 이유의 `code` 는 리뷰가 없을 때와 같은 `review-missing` 이다. 큐의 리뷰 요청과 루프의 `AUTO-MERGE-NO-REVIEW` 알림이 그대로 돈다.
    - 앞 커밋의 영수증은 인정하지 않는다. 그 위에 기준 브랜치만 합쳤을 때만 인정한다. 큐는 인정하지 않는 영수증을 없는 것으로 보고 새 리뷰를 요청한다.
    - 커밋에 연결된 GitHub 계정이 없거나 커밋이 250개 이상이면 누구의 것인지 알 수 없다. 이때도 리뷰를 기다린다.
    - author 와 committer 의 메일을 모두 봇의 것으로 꾸민 커밋은 가려내지 못해 리뷰 없이 통과한다([알려진 한계](../unread-commits/design.md#봇이-스스로-올린-커밋)).
  - 커밋 목록을 읽지 못하면 `lookup` 이유로 막는다.
  - 인정한 작성자와 체크는 `basis` 와 `notes` 에 같은 글로 남긴다. `basis` 는 루프 로그에만 나오기 때문이다.
- 리뷰 계정의 사용 한도로 리뷰하지 못한 PR 은 묻는 곳마다 다르게 다룬다. 한도로 실패한 리뷰 체크는 `ci` 의 실패로 세지 않는다. 믿는 봇이 한도에 걸렸다는 댓글만 남긴 때도 같다.
  - 루프는 막는다(`review-quota`). 리뷰 없이 자동 머지되지 않게 한다.
  - 머지 전 검사는 막지 않고 알림 줄로 낸다.
  - 머지 큐는 코디네이터가 diff 를 읽고 지금 HEAD 에 확인 댓글을 남겨야 통과시킨다(`review-quota-unconfirmed`).

**독립 검증 조건**

- 기록이 없거나 검증 요청을 취소한 PR 은 막지 않는다. 조회 실패도 `lookup` 이 아니라 이 종류로 내어, 큐가 검증 때문에 뺀 PR 로 기록하게 한다.
- `verification-choice` 는 worker 가 준비됨 보고에서 고른 기록이 이 PR 번호로 있으면 걸리지 않는다. 고른 뒤 커밋이 붙어도 다시 보지 않는다([독립 검증 설계](../verify-before-merge/design.md)).
- `verification-update` 는 앞 독립 검증을 이어 쓰려면 기준 브랜치를 먼저 합쳐야 한다는 이유다.
  - 뒤에 기준 브랜치를 합치고 다시 묻는 자리에서는 막지 않고 알림으로 낸다. 루프의 `auto` 와, [위 표](#호출부가-묻는-자리)에서 `mergesBase` 를 주는 자리다.
  - 앞 통과를 이어 쓰는 PR 이면 이 조건이 체크와 라벨도 읽는다. 규칙은 [독립 검증 설계](../verify-before-merge/design.md#앞-통과를-이어-쓰는-판정)가 갖는다.

**로컬 변경 조건**

- 워크트리 HEAD 가 PR HEAD 와 같거나 그 조상이고 추적 파일이 깨끗하면 걸리지 않는다. 큐가 base 를 합쳐 PR HEAD 만 앞선 경우와, 추적하지 않는 파일만 있는 경우가 여기 든다.
- 두 HEAD 가 갈라졌으면 막는다.
- PR 브랜치를 rebase 하는 중인 워크트리는 git 목록에 브랜치 이름이 없다. rebase 기록으로 찾고, rebase 전 브랜치 끝의 커밋도 함께 본다.
- 넘기는 길은 코디네이터의 `--allow-local PR번호:상태:이유` 뿐이다. 루프와 worker 가 주면 명령이 거절하고, 루프의 물음(`auto`)에는 이 값을 쓰지 않는다.
  - 상태 값은 워크트리 HEAD 와 변경 내용으로 만든다. 그 뒤 커밋이나 수정이 생기면 다시 막힌다.
  - 넘긴 이유는 `LOCAL-WORK-ACK` 줄로 그 PR 의 큐 로그에 남긴다.

**이슈와 공개 지식 조건**

- 이슈 조건의 규칙은 [기능 이슈 추적](../../orch/issue-tracking/design.md#pr-본문의-이슈-참조)이 갖는다.
- 공개 지식 조건은 `docs/knowledge/public/` 이 있거나 `knowledge.public_sources` 를 둔 저장소에서만 켠다. 그 경로를 바꾼 PR 만 최신 기준 브랜치와 합친 결과로 본다([공개 지식 저장소 설계](../../knowledge/knowledge-public-repo/design.md#첫-공개와-머지-검사)).

### 체크 판단

`core/checks.ts` 의 `judgeChecks` 하나가 롤업 행을 통과, 실패, 진행 중으로 나눈다. 전에는 머지 큐의 jq 식과 루프의 코드가 따로 판단했다.

- **체크 없음**: 남은 행이 하나도 없으면 진행 중으로 본다. `queue.allow_no_checks` 를 켰고 필수 체크 이름도 없으면 통과다. 필수 체크 이름이 있으면 켰어도 진행 중이다.
- **나타나지 않은 필수 체크**: 이름은 필수인데 행이 없으면 진행 중으로 본다.
- **SKIPPED**: 나타난 체크로 세고 기본으로 통과다. GitHub 브랜치 보호와 같다. 막기로 정한 체크의 SKIPPED 만 실패로 세고 실패 줄에 `<이름>(SKIPPED)` 로 적는다.

묶기(`queue.batch`)를 켠 저장소의 Draft 는 다르게 판단한다. CI 를 묶음 PR 에서 돌리므로 Draft 에서 CI 가 돌지 않아도 worker 가 준비됨을 보고할 수 있어야 한다.

- 도는 체크가 없을 때, 체크가 하나도 없거나 필수 체크가 나타나지 않았으면 `ready` 가 아니라 `merge` 단계의 이유로 낸다.
- 필수 체크를 건너뛴 것(`ci-skipped`)도 같다. `queue.block_skipped_required` 를 켜지 않았어도 낸다.
- 실패한 체크와 도는 체크는 그대로 `ready` 단계에서 막는다.

무엇이 필수이고 어느 SKIPPED 를 막는지는 `requiredFor` 가 정한다.

- 규칙(`queue.required_rules`)이 더한 체크는 `rulesRequire` 가 라벨과 바뀐 파일로 고른다. 기존 필수 체크와 같게 판정하고, 설정과 상관없이 SKIPPED 도 막는다. 라벨로 일부러 돌리려는 체크라서다.
- `queue.block_skipped_required` 를 켜면 기존 필수 체크의 SKIPPED 도 막는다. 필수가 아닌 체크의 SKIPPED 는 그대로 통과다.
- 머지 큐의 체크 대기도 같은 함수로 라벨과 바뀐 파일을 HEAD 마다 읽어, 규칙이 더한 체크를 기다린다. 캐시 없이 읽을 때는 같은 HEAD 여도 라벨을 다시 읽는다. 머지 직전 판정은 캐시 없이 읽은 라벨을 쓴다.

필수 체크 이름은 머지 큐도 `ruleChecks`(저장소 규칙 API)로 읽는다.

- `--required` 가 있으면 그 값을 쓰고 규칙 API 를 부르지 않는다.
- `ruleChecks` 는 GitHub 플랜 제한으로 빈 목록을 돌려줬는지도 알려 준다. 머지 큐가 그때 경고 로그를 낸다. 규칙 출력을 해석하지 못하면 예외로 올린다.

체크가 하나도 없을 때 기다리는지는 자리마다 다르다.

- 머지 큐가 차례 PR 을 처음 볼 때는, 필수 체크 이름도 없으면 기다리지 않고 바로 멈춘다.
- 머지 전 검사의 `--wait`, 큐 끝의 마지막 재판정, 기준 브랜치를 막 합친 HEAD 에서는 첫 체크를 기다린다.

기다릴 때 `waitChecks` 는 필수 체크가 나타나지 않을 때와 같은 한도(`--missing-timeout`, 기본 5분)를 쓴다.
넘으면 `진행 중인 체크가 없는데 CI 체크가 <n>분째 하나도 나타나지 않는다. CI 가 없는 저장소면 queue.allow_no_checks 를 켠다` 로 멈춘다.

체크가 끝난 시각을 읽는 코드는 기다리는 간격을 정할 뿐 판단이 아니라서 합치지 않았다. work-board 의 `ciPassed` 도 바꾸지 않았다(스펙 DECISION9).

### 루프의 대기 문구

루프는 돌려받은 첫 이유의 `wait` 를 `AUTO-MERGE-WAIT #<PR> <wait>` 로 로그에 쓴다. PR 하나에 한 줄이다.

| 이유 | 대기 문구 |
| --- | --- |
| Draft | `draft` |
| 체크 | `CI failed`, `CI pending`. 체크가 하나도 없어도 `CI pending` 이다 |
| 체크 조회 실패 | 필수 체크 규칙을 읽지 못했으면 `CI 규칙을 읽지 못했다`, 그 틱의 CI 감시가 값을 주지 않았으면 `CI 없음`(체크가 없다는 뜻이 아니다) |
| 독립 검증을 고르지 않음 | `독립 검증이 필요한지 아직 고르지 않았다` |
| 이미 건 HEAD | `이미 건 HEAD`, `base 합치기 요청 한도로 보류한 HEAD` |
| 리뷰 설정 없음 | `자동 머지는 queue.auto_review 의 trusted_bots 나 review_checks 가 필요하다` |
| 스레드 | `미해결 스레드 <n>` |
| HEAD 변경 | `HEAD 가 바뀌었다` |
| 이슈 | `이슈 참조: <문구>` |
| 공개 지식 | `공개 지식 검사 위반: <경로> <사유>`, `공개 지식 검사 불가: <사유>`. git 이 실패해 합친 결과를 검사하지 못한 때도 대기다 |
| 큐가 읽지 않은 커밋으로 보류 | `큐가 읽지 않은 커밋으로 보류했다. HEAD <커밋> 의 리뷰나 사람이 다시 걸기를 기다린다` |
| 독립 검증, 로컬 변경, 리뷰 없음, 봇의 거절, 리뷰 한도 | 머지 큐의 문구와 같다 |

- `wait` 가 없는 이유는 대기 줄이 아니라 `WATCH-ERROR auto-merge` 로 낸다. 스레드 명령과 PR 조회의 실패, 공개 지식 검사에 쓸 base 나 HEAD 를 받지 못한 실패가 여기 든다. 조회 실패의 문구는 루프가 넘긴 읽기 함수가 만든다.
- `review-missing` 이면 `AUTO-MERGE-NO-REVIEW` 를 HEAD 마다 한 번 보낸다. HEAD 변경이 먼저 걸리므로 옛 HEAD 로 이 알림을 보내지 않는다.
- 보드 파일을 읽지 못하면 그 틱의 자동 머지 전체를 건너뛴다. 보드는 틱에 한 번만 읽어 `known` 으로 넘긴다.

work-board 는 이 문구를 정규식(`WAIT_TEXTS`)으로 찾아 짧은 말로 바꿔 보여 준다. 리뷰 설정이 없다는 문구는 `^(?:기능 )?자동 머지는 queue\.auto_review` 로 찾아 "독립 리뷰 설정 없음" 으로 보인다(스펙 DECISION13).

조건 표의 `wait` 문구를 고정 목록, `WAIT_TEXTS` 와 대조하는 테스트가 있다. 문구를 바꾸면 이 테스트가 먼저 실패한다. 정규식이 없어 창에 그대로 보이는 문구(`HEAD 가 바뀌었다`, `독립 검증이 필요한지 아직 고르지 않았다`)는 같은 테스트에 따로 적는다.

### 머지 전 검사와 머지 큐의 출력

| 이유 | 머지 전 검사 | 머지 큐 |
| --- | --- | --- |
| HEAD 변경(`head`) | `GATE-FAIL` 과 그 이유 하나 | 가장 먼저 본다. base 만 합친 새 HEAD 면 이어서 검사하고, 다른 커밋이 섞였으면 보류한다(`HeadChanged`) |
| 준비 단계(`ready`) | `GATE-FAIL <PR>` 과 이유 줄 | 종류에 따라 나눈다(아래) |
| 묶기를 켠 저장소의 Draft 에서 돌지 않은 CI | `HOLD <문구>` | Draft 라 이 이유를 보기 전에 멈춘다 |
| Draft | `HOLD <문구>`. 준비 조건이 통과하면 종료 코드 0 | `GATE-HOLD <문구>` 와 `STOP <PR> <문구>` |
| 독립 검증 | `HOLD <문구>` | `GATE-HOLD <문구>` 와 `STOP <PR> <문구>`. 구현한 worker 에게 알리지 않는다 |
| 로컬에서 고치는 중 | `GATE-FAIL` 과 이유 줄 | `STOP <PR> <문구>`. worker 에게 알린다 |

머지 큐는 준비 단계 이유를 아래처럼 나눈다.

- `conflict` 가 있으면 충돌 처리로 간다.
- `threads`, `evidence`, `migration`, `private`, `plan`, `local` 이 있으면 worker 에게 알리고 보류한다.
- 나머지는 알리지 않고 보류한다. 체크 실패는 상주 루프의 CI 감시가 worker 에게 알린다.

독립 검증과 로컬 변경으로 뺀 PR 은 `store/merge/verification-holds.json` 에 적는다. 이유가 풀리면 루프가 같은 HEAD 를 다시 건다.

독립 검증에는 예외가 둘 있다. `verification-update` 만 남았으면 보류하지 않고 기준 브랜치를 합친 뒤 다시 판정한다. 앞 통과를 이어 쓰고 머지한 PR 은 `VERIFICATION-CARRIED <PR> <이유>` 줄을 낸다.

### 설정

| 키 | 꼴과 기본 | 뜻 |
| --- | --- | --- |
| `queue.allow_no_checks` | bool, false | true 면 CI 체크가 하나도 없는 PR 을 체크 통과로 본다. CI 가 없는 저장소가 켠다(REQ4) |
| `queue.block_skipped_required` | bool, false | true 면 필수 체크가 SKIPPED 로 끝났을 때 막는다(저장소가 보낸 요청 141) |
| `queue.required_rules` | `{ when: { label?, paths? }, require }` 목록, 없음 | `when` 이 맞으면 `require` 의 체크를 필수로 더한다(요청 141) |
| `queue.verification_carry_over` | `{ enabled, reverify_paths, reverify_labels?, without_base_merge?, bot_overlap? }`, 없음 | 켜면 기준 브랜치가 PR 과 같은 파일을 바꿔도, 정한 조건을 모두 만족할 때 앞 독립 검증의 통과를 이어 쓴다 |
| `queue.up_to_date_when` | `always`, `overlap`, `risky`. `always` | `queue.require_up_to_date` 를 켰을 때 어느 PR 에 최신화를 요구할지 정한다. `risky` 는 위험한 PR 에만 요구한다 |
| `queue.batch` | `{ enabled, risky_paths }`, 없음 | 켜면 여러 PR 을 한 번의 CI 로 묶어 머지할 수 있다. `risky_paths` 를 고친 PR 은 묶지 않는다. Draft 의 `ci` 단계도 바꾼다 |

- **`queue.block_skipped_required`**: 경로에 따라 필수 체크를 건너뛰게 짠 저장소가 갑자기 막히지 않게 기본은 통과다.
- **`queue.required_rules`**: `label` 은 PR 에 그 라벨이 있다는 뜻이고, `paths` 는 바뀐 파일 가운데 glob 에 맞는 것이 하나라도 있다는 뜻이다. 둘 다 적으면 둘 다 맞아야 한다.
  - `paths` 와 `require` 는 문자열이나 그 목록이다. glob 문법은 `queue.integration_tests` 의 `paths` 와 같고 `<모듈>` 은 쓰지 않는다.
- **`queue.verification_carry_over`**: 조건은 [독립 검증 설계](../verify-before-merge/design.md#앞-통과를-이어-쓰는-판정)가 갖는다.
- **`queue.up_to_date_when: risky`**: 위험한 PR 은 `verification_carry_over` 의 `reverify_paths` 나 `reverify_labels` 에 맞는 PR 이다. 라벨이나 바뀐 파일을 읽지 못해도 위험한 PR 로 본다.
  - 경로는 PR 이 바꾼 파일과 기준 브랜치에 합쳤을 때 바뀔 파일로 본다. 기준 브랜치가 폴더를 옮기면 PR 의 변경이 위험한 경로로 들어갈 수 있다.
  - 통과한 독립 검증을 [봇만 바꾼 겹침](../verify-before-merge/design.md#봇만-바꾼-겹침)으로 이어 쓰는 PR 에는 요구하지 않는다. 독립 검증을 요청하지 않은 위험한 PR 에는 이 예외가 없다.
  - 최신화하지 않기로 한 PR 은 머지 직전에 라벨과 파일을 다시 읽는다. 리뷰를 기다리는 사이 위험한 라벨이 붙을 수 있다.
  - 상주 루프의 최신화(`pipeline.refresh_slots`)와 묶을 PR 고르기도 같은 판정(`lib/queue/risky-update.ts`)을 쓴다. 묶음 PR 에는 구성 PR 의 라벨이 없어 늘 최신화를 요구한다.

세 호출부가 모두 설정 파일에서 직접 읽는다. 명령줄 옵션은 만들지 않는다. 머지 전 검사만 읽는 키의 목록(`QUEUE_GATE_KEYS`)에는 넣지 않고, 세 곳이 함께 읽는 키의 목록(`core/config.ts` 의 `QUEUE_READINESS_KEYS`)에 넣는다.

루프의 CI 감시도 `queue.allow_no_checks` 를 따른다. 켠 저장소에서는 필수 체크 이름도 체크도 없는 PR 에 `ci-passed` 이벤트가 난다.
키의 원본 문서는 [`docs/data-schema.md`](../../../data-schema.md) 의 "config.json 에 더하는 절" 이다.

### draft 로 CI 를 미루는 옵션 제거

Draft PR 의 CI 를 건너뛰었다가 머지 직전에 Ready 로 바꿔 돌리던 옵션을 없앴다(스펙 DECISION12).
쓰는 저장소가 없었다. 그때는 Draft 가 준비 단계부터 막았으므로, 남겨 두면 그 저장소의 worker 가 머지 전 검사를 통과하지 못했다.

| 없앤 것 | 지금 쓰면 |
| --- | --- |
| `orch queue ready` 명령 | 한 줄 안내와 종료 코드 2 를 낸다 |
| `before-ready`, `pr-ready` 이벤트 | 남은 핸들러 파일과 시간 제한 설정은 무시하고 doctor 가 알린다 |
| `--skipped-is-missing` 옵션 | 모르는 옵션으로 종료 코드 2 를 낸다. SKIPPED 인 체크는 늘 나타난 체크로 센다 |
| `queue.skipped_is_missing`, `pipeline.ready_slots` 설정 | 읽지 않는 옛 키로 남겨 설정 오류가 되지 않게 한다(DECISION7) |

`orch doctor` 는 아래를 찾으면 `DRAFT-CI-RETIRED <자리>` 경고를 낸다. 종료 코드는 바꾸지 않는다.

- 설정 파일의 `queue.skipped_is_missing`, `pipeline.ready_slots`, `hooks.timeouts.before-ready`, `hooks.timeouts.pr-ready`
- `.orch/hooks/` 의 `before-ready`, `pr-ready` 핸들러 파일
- 저장소 오버레이(`.orch/overlay.md`)와 공통 지시서 사본의 `orch queue ready` 문구

`pipeline.update_behind_drafts` 는 읽는 명령이 없는 다른 기능의 예약 키라 다루지 않았다.

## 실패와 일관성

- **조회 실패**: 통과로 보지 않는다. gh 재시도 횟수와 간격(`MERGE_QUEUE_GH_RETRIES`, `MERGE_QUEUE_GH_RETRY_SECONDS`)은 호출부가 `ReadOptions` 로 넘긴 값을 쓴다.
- **판단 중 HEAD 변경**: base 만 합친 새 HEAD 면 머지 큐와 머지 전 검사의 `--wait` 는 새 HEAD 에서 검사를 이어 간다.
  - 다른 커밋이 섞였으면 머지 큐는 보류하고 머지 전 검사는 실패로 낸다. 루프는 어느 때든 다음 틱에 다시 본다.
- **판단과 머지 사이**: 머지 큐가 머지 직전과 머지 명령 바로 앞에서 [다시 묻고](#호출부가-묻는-자리), `--match-head-commit` 으로 판단한 HEAD 만 머지한다.
- **보드 읽기**: 잠금 없이 한 번 읽는다. 보드는 옆 파일에 쓰고 이름을 바꾸므로 반쯤 쓰인 파일을 읽지 않는다. 읽지 못하면 준비 단계의 `lookup` 이유라 머지 전 검사도 실패한다.
- **설정 키의 순서**: 옛 버전은 `queue.allow_no_checks` 를 설정 오류로 본다. CI 가 없는 저장소는 플러그인을 갱신한 뒤에 켠다.

gh 를 부르는 비용은 아래와 같이 정했다.

- 루프는 앞 조건을 모두 넘은 PR 만 gh 로 읽는다. 스레드, 리뷰와 파일을 함께 읽는 PR 조회 한 번, 영수증 순이라 후보 하나에 두세 번이었다(설계할 때의 수).
- REQ6 때문에 PR 조회와 스레드 명령이 캐시를 쓰지 않는다. 그래도 PR 조회까지 오는 PR 은 CI 가 통과했고 Draft 가 아니고 미해결 스레드가 없는 PR 뿐이다.
- 리뷰 설정이 없는 저장소에서는 모든 PR 이 `review-config` 에 걸린다. 이 조건을 gh 조회 앞에 두어 틱마다의 헛된 조회를 없앴다(DECISION11).
- 머지 전 검사와 머지 큐의 조회를 합쳐 호출 수를 줄이는 일은 하지 않았다(DECISION9).

## 검증 전략

| 대상 | 방법 | 요구사항 |
| --- | --- | --- |
| 조건 판단 | snapshot 값을 직접 만들어 조건마다 통과, 걸림, 조회 실패, `need` 를 본다. 가짜 gh 가 필요 없다 | REQ1-REQ7 |
| 범위 | 같은 snapshot 에 `light` 와 `full` 로 묻는다. `light` 의 이유는 `full` 의 이유 가운데 가벼운 조건의 것과 같아야 한다 | REQ1 |
| 세 호출부의 같은 답 | 같은 PR 상태를 머지 전 검사, 머지 큐, 루프에 넣고 출력에서 읽은 이유 종류를 대조한다 | REQ1 |
| 두 단계 | 보류가 있으면 `blocksReady` 는 false, `blocksMerge` 는 true 인지 본다 | REQ2 |
| 체크 판단 | 허용한 실패, SKIPPED, 진행 중, 체크 없음을 한 표로 본다 | REQ1, REQ4 |
| 묶기를 켠 저장소의 Draft | 돌지 않은 CI 만 `merge` 단계가 되고, 실패와 진행 중, Ready PR, 묶기를 끈 저장소는 그대로인지 본다 | 묶음 머지 스펙 REQ6 |
| HEAD 변경 | 값 하나의 `head` 가 다를 때 다른 이유가 버려지고 `head` 하나만 남는지 본다 | REQ6 |
| 값 읽기 | 가짜 gh 로 재시도, `UNKNOWN` 다시 읽기, 캐시 끄기, 읽지 않아도 되는 값을 건너뛰는지, 읽지 못하면 `ok: false` 가 되는지 본다 | REQ6, 스펙 DECISION11 |
| 옵션 제거 | 옛 설정 키가 있어도 설정을 읽고, doctor 가 `DRAFT-CI-RETIRED` 를 내는지 본다 | REQ3 |

테스트는 스크립트 옆의 `*.spec.ts` 다. 조건의 뜻은 `core/merge-readiness.spec.ts`, 체크 판단은 `core/checks.spec.ts`, 값 읽기는 `lib/pr/merge-readiness.spec.ts` 에서 본다.

출력 줄을 그대로 고정한 기록은 `skills/orch/tests/golden/` 의 `gate` 와 `loop` 에 있다.
호출부 테스트(`queue/queue-gate.spec.ts`, `queue/merge-queue.spec.ts`, `loop/orch-loop-auto-merge.spec.ts`)에는 통과 하나, 걸림 하나와 출력 형식을 남긴다.

`skills/orch/tests/structure/core-boundary.spec.ts` 가 core 파일의 import 와 외부 상태 접근을 검사한다.

## 전환 기록

동작이 그대로인 리팩토링을 먼저 머지하고 동작 변경을 뒤에 머지했다. 리팩토링이 기존 테스트의 기대값을 그대로 통과하는지로 동작이 바뀌지 않았음을 확인하려는 것이었다.
호출부마다 달랐던 조건은 임시 값(`compat`)으로 남겼다가 뒤 PR 이 모두 지웠다.

- "draft 로 CI 미루기" 옵션 제거를 Draft 를 막는 변경보다 먼저 머지했다. 순서가 바뀌면 옵션은 남았는데 머지 전 검사가 Draft 를 막는 기간이 생기기 때문이다(그때는 Draft 가 준비 단계부터 막았다).
- 리팩토링 가운데 하나만 루프의 결과를 바꿨다. 루프가 CI 감시의 기록이 아니라 그 틱의 롤업으로 체크를 판단한다(사용자 2026-11-24 수용).
  - CI 실패 알림을 보내지 못한 틱에만 결과가 다르다. 전에는 기록이 이전 값으로 되돌아가 옛 `passed` 로 걸 수 있었고, 지금은 `CI failed` 로 기다린다.
- 스레드 명령이 숫자가 아닌 것을 내면 머지 전 검사도 조회 실패로 본다. 전에는 그 출력을 이유 문구에 넣었다.

## 결정

스펙의 DECISION1~DECISION16 은 다시 적지 않는다. 아래는 이 설계의 결정이고, 번호는 이 문서 안에서만 쓴다.

### 판단의 구조

| ID | 결정 | 답 | 누가 |
| --- | --- | --- | --- |
| DECISION1 | 읽기와 판단을 나누는 자리 | snapshot 값에서 나눈다. 판단과 조건 순회는 core, 읽기는 lib | 작성자 |
| DECISION2 | 두 단계의 표현 | 질문에 단계를 넣지 않고 이유마다 단계를 붙인다 | 작성자 |
| DECISION3 | 루프만 보는 조건 | "이미 건 HEAD" 와 "리뷰 설정 없음" 을 `ask.auto` 가 있을 때만 켜지는 조건으로 표에 둔다 | 작성자 |
| DECISION12 | 평가 순서와 출력 순서 | 조건 표에 두 순서를 따로 둔다 | 작성자 |
| DECISION13 | HEAD 변경의 처리 | 조건으로 모으지 않고, 걸리면 다른 이유를 버린다 | 작성자 |

- **DECISION1**: 값을 만드는 쪽이 둘(직접 조회, 루프의 틱 값)이고 테스트도 값을 직접 만든다([ADR-028](../../../adr/028-orch-core-layer.md)). 순회를 lib 에도 두면 범위와 단계 규칙이 두 벌이 된다.
- **DECISION2**: 머지 전 검사는 한 번 물어 `ready` 이유로 실패하고 `merge` 이유를 `HOLD` 로 내야 한다. 단계를 질문에 넣으면 두 번 물어야 한다.
- **DECISION3**: 첫 이유 하나만 남기는 루프의 문구 순서를 표 하나로 지킨다. 표 밖에 두면 루프가 조건 사이에 끼워 넣는 코드를 따로 가져야 한다.
- **DECISION12**: 루프의 첫 이유 순서와 머지 전 검사, 머지 큐의 이유 줄 순서가 서로 다르다. 순서 하나로는 둘 가운데 하나의 출력이 바뀐다.
- **DECISION13**: 옛 HEAD 로 읽은 충돌이나 스레드로 worker 에게 알리면 틀린 지시가 된다. 전에도 HEAD 가 바뀌면 그 자리에서 멈췄다.

### 조건과 호출부

| ID | 결정 | 답 | 누가 |
| --- | --- | --- | --- |
| DECISION4 | 체크 대기 뒤 판단 | 머지 큐도 대기 뒤에 진행 중, 나타나지 않은 체크를 본다 | 작성자 |
| DECISION5 | 루프와 마이그레이션 base 번호 | 조건은 가벼운 범위에 두고 루프는 `skip: migration` 으로 묻는다 | 작성자 |
| DECISION6 | 리뷰 설정 없음 문구와 창 표시 | 문구에서 "기능" 을 빼고 `WAIT_TEXTS` 의 그 정규식 한 줄만 넓힌다 | 작성자 |
| DECISION8 | `finish-pr.ts` | 고치지 않는다 | 작성자 |
| DECISION9 | 조회 합치기 | 하지 않는다. 값 하나에 한 번 조회하던 단위와 순서를 그대로 둔다 | 작성자 |
| DECISION11 | 리뷰 설정 없음 조건의 순서 | 스레드 조회 앞으로 옮긴다 | 사용자 2026-11-24 |
| DECISION14 | 로컬 변경 조건의 단계 | `ready` 로 두어 머지 전 검사도 실패한다 | 작성자 |

- **DECISION4**: 스펙 REQ1 을 따른다. 전에는 대기 직후 새 체크가 붙으면 머지 직전 확인에서 멈췄다. 멈추는 것은 같고 자리와 문구만 앞당겨진다.
- **DECISION5**: 스펙 DECISION14 를 따른다. 루프는 뒤 단계에서 같은 `judgeMigrations` 로 다른 열린 PR 과 예약까지 넣어 보고 `MIGRATION-CLASH` 로 알린다.
- **DECISION6**: 스펙 DECISION13(사용자 결정 2026-11-24)의 적용 자리만 정했다. work-board 가 판단 결과를 직접 받는 일은 여전히 범위 밖이다.
- **DECISION8**: 머지된 뒤에 돌아 머지 전 조건을 보지 않는다. 기능 PR 인지(`featureBranch`)는 마무리 실패 처리에만 쓰여 REQ5 와 무관하다. 스펙의 범위 문장도 그렇게 고쳤다(사용자 2026-11-24).
- **DECISION9**: 리팩토링 PR 이 가짜 gh 테스트를 그대로 통과해야 했다. 가짜 gh 는 호출 횟수와 첫 필드로 응답을 고른다. 체크 조회의 HEAD 별 공유 캐시도 그대로 쓴다.
- **DECISION11**: 설정만 보는 조건이라 읽는 값이 없다. 뒤에 두면 리뷰 설정이 없는 저장소에서 끝내 머지되지 않을 PR 마다 틱마다 스레드 명령과 PR 조회를 부른다.
  - 그 저장소에서는 미해결 스레드가 있는 PR 의 대기 문구도 "리뷰 설정 없음" 으로 바뀐다.
- **DECISION14**: 스펙 DECISION16 을 따른다. worker 가 push 하지 않은 고침을 두고 준비됨을 보고하는 것도 막는다.

### 설정

| ID | 결정 | 답 | 누가 |
| --- | --- | --- | --- |
| DECISION7 | 옛 draft 옵션 설정 | 읽지 않지만 설정 오류로 막지 않고 doctor 가 `DRAFT-CI-RETIRED` 로 알린다 | 작성자 |
| DECISION10 | `queue.allow_no_checks` | 설정 파일에서만 읽고 기본은 false | 작성자 |

- **DECISION7**: 스펙 DECISION12 의 "doctor 가 경고" 를 따른다. 옛 리뷰 키(`LEGACY-REVIEW-KEY`)와 같은 방식이다. 설정 오류로 막으면 플러그인 갱신만으로 루프와 머지 큐가 멈춘다.
- **DECISION10**: 스펙 DECISION5 를 따른다. 저장소 성격이라 명령마다 줄 값이 아니다.

### 장기 결정

세 결정 모두 새 ADR(장기 결정 기록)을 만들지 않았다.

| 결정 | 종류 | 현재 규칙의 원본 |
| --- | --- | --- |
| 머지 전 조건의 원본은 조건 표 하나다. 호출부는 범위만 고르고, 보류는 머지 단계에서만 막는다 | architecture | `skills/orch/scripts/core/merge-readiness.ts` 의 조건 표 |
| 루프가 준비된 PR 을 스스로 건다 | architecture | [자동 머지 흐름](flow.md) |
| 값 판단은 core, 외부 실행은 lib | architecture | [ADR-028](../../../adr/028-orch-core-layer.md) |

**조건 표 하나**: 머지 판단 기능 하나의 구조라 ADR 이 필요 없고, 이 절이 이유를 갖는다.

- 같은 질문에 세 곳이 따로 답해, 보드 보류는 루프만, 통합 테스트 기록은 머지 전 검사와 머지 큐만 보는 식으로 어긋났다.
- 되돌리려면 머지 전 검사, 머지 큐, 루프의 코드와 출력 계약을 함께 바꿔야 한다. 뒤에 work-board 가 이 결과를 받는 작업도 이 결정을 다시 참조한다.
- 기각한 방법은 둘이다.
  - 호출부마다 조건 목록을 두고 공통 함수만 나눠 쓴다. 조건과 순서가 다시 세 곳에 흩어진다.
  - 단계를 질문으로 나눈다. DECISION2 의 이유로 두 번 물어야 한다.
- 감당할 것: 출력과 gh 호출 순서를 지키려고 lib 가 값 하나를 읽을 때마다 core 에 다시 묻는다. 조건이 늘면 읽는 순서(`READ_ORDER`)도 정해야 한다.

**루프가 스스로 건다**: 이유는 [자동 머지 흐름](flow.md#자동-머지를-이렇게-정한-이유)이 갖는다. 이 설계는 그 결정을 대체하지 않는다. 루프의 판단이 큐를 걸기 전의 사전 확인이라는 점은 가벼운 범위로 유지된다.

**값 판단은 core**: [ADR-028](../../../adr/028-orch-core-layer.md) 을 그대로 따른다. core 파일은 경계 검사를 받는다.
