# 2. 에이전트 고르기

**일의 내용으로 행을 고르고, 그 행의 후보와 이유를 지시서에 적는다. `launch-worker` 는 이 조합을 기준으로 띄운다.**
에이전트·모델·effort 가운데 하나라도 행의 후보와 다르면 `worker` 칸의 `outside` 에 이유를 적는다. 사용자가 지정한 경우도 같다. 사용 한도는 적지 않는다. 띄우기가 [한도 표](#사용-한도에-걸렸을-때)로 바꾸고 이유를 남긴다.
줄의 형식은 [`spec-writing.md`](spec-writing.md) 의 「넣을 것」 이 소유한다. 명령 예시는 고른 값을 `$AGENT`, `$MODEL`, `$EFFORT` 변수로 받는다.
선택 근거와 실측은 [evidence.md](../../../docs/features/orch-routing/evidence.md), 사용자 결정은 [worker 모델 선택 스펙](../../../docs/features/worker-model-choice/spec.md) 에 둔다.

<a id="기본-후보에서-뺀-모델"></a>

## 모델

코디네이터가 일의 내용으로 행을 고른다. 정해진 문구나 줄만 바꾸는 문서 수정은 `simple-apply`, 문단이나 규칙을 새로 쓰거나 판단이 필요한 문서 일은 `design` 이다.
어려운 일인지는 코디네이터가 판단하고 `이유:` 에 어려운 까닭을 적는다.
후보 칸은 `에이전트` `모델` `effort` 조합을 ` / ` 로 나눠 적는다. 리뷰는 구현 제공자에 따라 후보를 고른다. 근거의 실측은 2026-12-16 기준이며 비용은 PR 하나당 API 환산 금액이다.

| id | Task 성격 | 후보 | 고르는 기준 |
| --- | --- | --- | --- |
| `impl-planned` | 계획서가 수정 위치와 검증 명령을 정한 구현 | `codex` `gpt-6.2-sol` `medium` | $4.28, CI 실패 0.27회. Codex low $8.80, Claude $12.77 |
| `impl-explore` | 저장소를 탐색해야 하는 여러 파일 구현 | `codex` `gpt-6.2-sol` `medium` | $5.36 대 Claude $8.68, 첫 리뷰 심각 지적 0 대 0.35회 |
| `small-fix` | 수정 위치가 정해진 작은 코드 수정. 분기나 상태가 있는 것 | `codex` `gpt-6.2-sol` `low` | $1.79 대 Claude $2.88, Grok $7.69 |
| `simple-apply` | 정해진 문구나 줄만 바꾸는 문서 수정, 설정 한 줄, 리뷰 지적 단순 반영 | `claude` `claude-haiku-5-5` `기본` | $0.05 |
| `design` | 일반 기능의 technical-design, spec 인터뷰, 문단이나 규칙을 새로 쓰는 문서 일 | `codex` `gpt-6.2-sol` `medium` | $3.56 대 Claude $6.65. Claude 는 품질 하한 미달 |
| `hard-design` | 어려운 디버깅, 계약 설계, 데이터 마이그레이션 | `codex` `gpt-6.3-astra` `medium` | 사용자 결정(2026-12-16) |
| `impl-hard` | 여러 모듈에 걸친 큰 구조 정리처럼 정말 어려운 구현 | `codex` `gpt-6.3-astra` `medium` | 사용자 결정(2026-12-16) |
| `visual` | 화면이나 이미지를 보고 판정, 브라우저나 앱 조작 | `claude` `claude-sonnet-5-5` `low` | 실측 없음. 기존 1순위 유지 |
| `ui-design` | 화면과 보고서의 UI 시안, 화면 구성 설계 | `claude` `claude-opus-5-5` `high` | 머지율과 비용으로 디자인 품질을 재기 어려워 사용자 결정(2026-12-16) |
| `review` | 리뷰와 검증 | `claude` `claude-sonnet-5-5` `high` / `codex` `gpt-6.2-sol` `medium` | 구현한 쪽과 다른 제공자를 고르고, 구현 모델보다 낮으면 [등급 표](#모델-등급)에서 올린다 |
| `security-review` | 공격 경로를 재현하는 보안 리뷰 | `claude` `claude-sonnet-5-5` `high` | Claude 만 고르고, 구현 모델보다 낮으면 [등급 표](#모델-등급)의 Claude 로 올린다 |

- `spec-lint`와 `launch-worker`는 제목이나 할 일에서 화면 시안 제작을 직접 요청하면 `ui-design` 행을 요구한다. 기존 시안을 보고 판정하거나 배경에서 언급하는 일은 이 검사에 걸리지 않는다.
- 다른 행, 에이전트, 모델, effort 를 쓸 이유가 있으면 프론트매터에 `worker.outside: "<이유>"` 를 적는다. 옛 형식은 `worker 선택:` 줄에 `후보 밖: <이유>` 를 적는다.
- 모델 인자를 생략한 신규 작업은 [하루 스냅샷](../../../docs/features/adaptive-routing/design.md#띄울-때의-추첨)의 비율로 추첨할 수 있다. 지시서는 표 후보나 현재 기본 후보를 쓴다. 첫 배정은 실행 한도 검사 전에 저장한다. 직접 고르는 값은 지시서의 `worker` 칸과 실행 옵션에 준다.
- 저장소 설정 `routing.pins`는 행마다 조합 하나를 고정한다. 고정 행에는 성과 배정과 계산 기본 후보를 적용하지 않는다. 지시서에 고정 조합이나 표 후보를 쓸 수 있고, 세대 변경과 한도 대체는 기존 규칙을 따른다.
- 작업 상세의 최초 배정과 실행별 실제 조합 및 변경 이유는 [작업 최초 배정과 종료 PR 관측](../../../docs/data-schema.md#작업-최초-배정과-종료-pr-관측)에 따라 조회한다.
- **결제와 잠금 경로의 일에는 Grok 을 고르지 않는다.** 다른 저장소의 결제 경로 작은 수정에서 Grok 이 잠금 순서 교착을 놓쳤다(2026-12-07).
  - Grok 을 고른 지시서의 코드 블록 밖 본문에 결제나 잠금 낱말(결제, 환불, 정산, 잠금, 락, 교착, 트랜잭션, payment, refund, lock, mutex, deadlock, transaction)이 있으면 `spec-lint` 가 `Grok` 경고 한 줄을 낸다. 띄우기는 막지 않는다.
- **사용자 인터뷰와 스펙을 쓰는 `spec` 단계에는 Grok 을 고르지 않는다.** 한 차례 맡겼을 때 목표와 먼 결정을 여러 번 묻고 위임받은 내용도 다시 물었다(사용자 결정 2026-12-17, [실측 기록](../../../docs/features/orch-routing/evidence.md#2026-12-17-grok-의-spec-단계-실측)).
  - Grok 을 고른 지시서의 `loop.stages`(옛 형식은 `기능 단계:`)에 `spec` 이 있으면 `spec-lint` 가 단계 줄에 `Grok` 경고 한 줄을 낸다. 띄우기는 막지 않는다.
- Grok 은 띄우기 전에 요금제 한도를 읽는다. 조회와 대체 순서는 아래 [사용 한도에 걸렸을 때](#사용-한도에-걸렸을-때)를 따른다.
- 옛 설정 `worker.prefer_provider` 는 없어졌다. 값이 남아 있으면 띄우기를 막지 않고 지우라는 경고 한 줄을 낸다.
- Opus 의 high 이상에 별도 근거를 요구하지 않고 ultra 도 따로 금지하지 않는다. 행과 다르면 모두 후보 밖 이유 하나로 다룬다.
- 기본 effort 는 `기본` 이라고 적고 실행 옵션 `--effort` 는 생략한다. 숫자 단계의 effort 와 같은 값으로 취급하지 않는다.
- 이유가 있는 실제 예외는 `LAUNCH-EFFECTIVE` 와 띄우기 기록의 `effective.candidateOverride` 에 행·에이전트·모델·effort·이유를 남긴다. effort 가 다르면 기존 키 `effortLimit` 에 행의 값을 남긴다.
- 새 지시서에는 `비교:` 항목과 `experiment:` 줄을 쓰지 않는다. `--active` 지시서와 같은 지시서·설정으로 이어 가는 기존 worker 는 옛 형식을 허용한다. 새 지시서나 설정을 바꾼 재시도는 다시 검사한다.
- `send-to-worker` 의 후속 지시서는 같은 worker 를 이어 가므로 행의 worker 대조와 옛 형식 거절을 건너뛴다. 전송 실패 뒤 다른 설정으로 새로 띄우면 launch 가 새 규칙을 검사한다.
- 원격 조회(ssh 로 원격 인스턴스를 조회하는 일)가 필요한 일은 행과 관계없이 `claude` 로 고르고 `outside` 에 `원격 조회` 를 적는다. 현재 원격 조회 작업의 결과 해석과 정리를 Claude 에 맡기는 선택 규칙이다. worker 는 명령을 직접 실행하지 않고 명령과 대상을 ask 로 코디네이터에게 보낸다. `spec-lint` 는 허락 줄의 ssh 와 codex 선택이 함께 있으면 「원격」 발견을 내고, 띄우기 전에 멈춘다. `--lint-ack` 으로도 넘기지 못한다.
- 모든 worker 의 한국어 커밋 검사는 git 훅이 맡는다. Codex 시작 설정은 [`launch.md`](launch.md) 의 「codex 준비 판정」 을 따른다.
- Codex worker 는 launch·resume 전에 현재 계정의 `codex debug models` 목록에서 모델과 effort 를 확인하며, 조회에 실패하면 경고하고 계속 띄운다.

### 리뷰 제공자

리뷰 worker 는 결과를 만든 worker 와 다른 제공자 하나로 정한다. 문서 일의 리뷰도 같다. 보안 리뷰는 구현 제공자와 관계없이 Claude 로 한다.
**리뷰 모델은 구현 모델과 같은 등급 이상이다(사용자 결정 2026-12-18).** 등급은 [모델 등급](#모델-등급) 표가 정하고, 다른 제공자를 먼저 고르는 규칙은 그 안에서 지킨다.
`orch spec review <PR>` 가 PR 브랜치의 구현 이력으로 제공자를 찾는다. 구현이 Codex 면 Claude, Claude 면 Codex 후보로 채우고, Grok 이면 Grok 이 아닌 첫 후보로 채운다. review 행의 후보가 구현 모델보다 낮으면 등급 표의 리뷰 후보로 올린다.
일반 선택 검사는 review 행이나 등급 표의 리뷰 후보인지 확인한다. 등급 표의 후보에는 `outside` 이유가 필요 없다.
`orch worker launch` 는 리뷰 PR 이 있는 지시서의 모델이 구현 모델보다 낮으면 거절하고 고칠 조합을 알린다. 일부러 낮출 때만 `--grade-ack "<이유>"` 를 준다. 한도 대체와 `orch worker relaunch` 도 낮은 후보를 건너뛰고, 남는 후보가 없으면 띄우지 않는다.
구현 모델은 PR 브랜치의 띄우기 이력에 남은 실제 실행 설정이다. 여러 모델이 이어서 만들었으면 가장 높은 등급에 맞춘다. 이력이 없으면 대조하지 못했다는 경고를 내므로 코디네이터가 직접 확인한다.
plan 의 critic 과 준비됨 전의 [독립 리뷰](independent-review.md) 하위 에이전트, worker 가 직접 하는 verify 검토는 worker 와 같은 제공자로 돈다. 다른 제공자의 리뷰는 코디네이터가 지시서에 적은 PR 과, 독립 리뷰가 없어 [완료 검증](verification.md#리뷰는-설정한-결과로-본다)이 리뷰 worker 를 정한 PR 에만 따로 띄운다.

### 모델 등급

리뷰 모델이 구현 모델보다 낮은지 이 표로 정한다. 숫자가 클수록 높고, `scripts/lib/accounts/model-grade.ts` 가 이 표를 읽는다.
effort 를 적은 모델은 그 effort 이상일 때 그 등급이다. 같은 계열의 새 세대는 같은 등급으로 본다. 새 계열을 다른 표에 넣을 때 이 표에도 넣는다.

| 등급 | 모델 | 리뷰 후보 |
| --- | --- | --- |
| 4 | Claude Fable 5.2, `gpt-6.3-astra` | `claude` `claude-fable-5-2` `medium` / `codex` `gpt-6.3-astra` `medium` |
| 3 | Claude Opus 5.5, `gpt-6.2-sol` `high`, `grok` `grok-4.7` `high` | `claude` `claude-opus-5-5` `high` / `codex` `gpt-6.2-sol` `high` |
| 2 | Claude Sonnet 5.5, `gpt-6.2-sol`, `gpt-6.1-terra` | `claude` `claude-sonnet-5-5` `high` / `codex` `gpt-6.2-sol` `medium` |
| 1 | Claude Haiku 5.5, `gpt-6-luna` | 2등급의 후보를 쓴다 |

아래 한도 표의 같은 등급 대응은 한도에 걸렸을 때 볼 순서라 이 표보다 낮은 모델도 들어 있다. 리뷰를 바꿔 띄울 때는 그 순서에서 구현 모델보다 낮은 것을 뺀다.

### 사용 한도에 걸렸을 때

**한도 때문에 사용자에게 묻지 않는다. 다음 제공자로 띄우고 결과만 알린다(사용자 결정 2026-12-18).** 기본 순서는 Codex, Grok, Claude 다.
지시서와 오버레이에는 한도 사정을 적지 않는다. 지시서에는 일에 맞는 행의 후보를 적고, 소진된 제공자를 건너뛰는 일은 띄우기가 맡는다.

실행 중인 worker 가 한도에 걸리면(`WORKER-LIMITED`) 아래 차례로 넘긴다.

1. 남은 커밋과 변경을 보고 지시서에 재개 절을 쓴다.
2. `orch worker relaunch --dispatch <id>` 를 부른다. 방금 걸린 제공자와 이 Run 에서 앞서 걸린 제공자를 건너뛰고 아래 표의 다음 제공자로 같은 워크트리에서 띄운다([`launch.md`](launch.md) 「다른 모델로 다시 띄우기」).
3. 무엇으로 바꿔 띄웠는지 사용자에게 한 줄로 알린다.
4. `USAGE-LIMIT` 과 함께 거부되면 쓸 제공자가 없는 것이다. 이때만 제공자마다 풀리는 시각을 사용자에게 알린다.

worker 가 저장소의 로컬 실제 검증 단계(실제 모델을 부르는 스택)에서 그 제공자의 한도에 걸릴 때도 묻지 않는다. 공통 지시서 틀의 `provider-limit-fallback` 규칙대로 한도가 남은 제공자로 바꿔 이어 가고, 바꾼 제공자와 모델을 PR 본문 검증 절에 적는다. 쓸 제공자가 없을 때만 코디네이터에게 알린다. 제공자를 바꾸는 방법은 저장소 오버레이와 문서가 갖는다.

사용자가 스스로 계정을 바꿨거나 한도가 풀렸으면 `orch worker resume --dispatch <id>` 로 앞 세션을 이어 갈 수 있다. Claude 는 `projects` 를 공유하는 프로필끼리면 계정을 바꿔도 이어지고, Codex 는 계정마다 세션 기록이 따로라 같은 계정에서만 이어진다.

루프는 한 시간마다 `LIMIT-CHECK <제공자>`를 DIGEST 로 모으며, 받으면 한도 해제를 확인해 `orch worker limit-clear <제공자>`로 알림을 끝낸다. 종료 조건과 처리 순서는 [사용 한도 확인 알림](replying.md#사용-한도-확인-알림)을 따른다.

시작 전 자동 대체는 같은 등급 대응 칸을 순서대로 읽는다. 한 단계 아래 칸은 코디네이터가 모델을 직접 고를 때만 쓴다.

| 걸린 모델 | 같은 등급 대응 | 한 단계 아래 |
| --- | --- | --- |
| Claude Opus 5.5 | `gpt-6.2-sol` `high`, `gpt-6.2-sol` `medium`, `grok` `grok-4.7` `high` | Claude Sonnet 5.5 |
| `gpt-6.2-sol` `high` | `grok` `grok-4.7` `high`, Claude Opus 5.5 | `gpt-6.2-sol` `medium` |
| `gpt-6.2-sol` `medium` | `grok` `grok-4.7` `high`, Claude Opus 5.5 `medium` | Claude Sonnet 5.5 |
| Claude Sonnet 5.5 | `gpt-6.2-sol`, `gpt-6.1-terra`, `grok` `grok-4.7` `high` | Claude Haiku 5.5 |
| `gpt-6.2-sol` `low` | `grok` `grok-4.7` `high`, Claude Sonnet 5.5 | `gpt-6-luna` |
| `gpt-6.2-sol` | `grok` `grok-4.7` `high`, Claude Sonnet 5.5 | `gpt-6-luna` |
| Claude Fable 5.2 | `gpt-6.3-astra` `medium`, `gpt-6.2-sol` `medium`, `grok` `grok-4.7` `high`, Claude Opus 5.5 `medium` | Claude Sonnet 5.5 |
| `gpt-6.3-astra` | `grok` `grok-4.7` `high`, Claude Fable 5.2 | Claude Opus 5.5 |
| Claude Haiku 5.5 | `gpt-6-luna`, `grok` `grok-4.7` `high` | 없음. 한도가 풀릴 때까지 기다린다 |
| `gpt-6-luna` | `grok` `grok-4.7` `high`, Claude Haiku 5.5 | 없음. 한도가 풀릴 때까지 기다린다 |

`orch worker relaunch` 에 조합을 직접 줄 때만 그 값을 지시서의 `worker` 칸에 반영하고 `outside` 에 이유를 적는다. 칸과 띄우는 값이 다르면 시작 전에 거부한다.

새로 띄울 때는 지시서와 대조하고 세대를 정한 뒤, Orca 에서 지금 고른 계정의 한도를 본다. 한도가 풀리는 시각이 남아 있을 때, 사용률이 100% 이상이거나 걸림 표시가 있으면 위 표의 같은 등급 대응을 순서대로 본다. 본 후보도 소진이면 그 후보의 대응까지 이어서 보아 세 제공자를 모두 확인한다. 후보 칸에 effort 가 없으면 앞 후보의 effort 를 쓴다. 쓸 후보가 없으면 워크트리와 Task 를 만들기 전에 모델과 한도별로 풀리는 시각을 알리고 가장 이른 시각도 보여 준다.

Grok 과 다른 모델은 서로 대체한다. 행 후보로 바꿀 때 effort 는 그 후보 칸의 값이다.

- Grok 이 바닥나면 지시서 행의 후보를 표 순서로 본다. 예를 들어 `small-fix` 는 `gpt-6.2-sol` `low` 를 보고, Codex 도 바닥나면 그 줄의 Claude 를 본다.
- Codex 나 Claude 가 바닥나면 위 표의 같은 등급 대응을 순서대로 본다.
- 기능 단계에 `spec` 이 있는 지시서는 Claude 를 먼저 보고 Grok 을 마지막에 본다. spec 단계에 Grok 을 고르지 않는다는 결정(2026-12-17)을 한도 대체에서도 지킨다.
- Codex 크레딧 소진처럼 풀리는 시각을 모르는 소진도 소진으로 본다. 이때 `USAGE-DEPLETED codex` 한 줄이 나온다. 그 뒤의 새 Codex 세션에 정상 한도가 보이거나 `orch worker limit-clear codex` 를 부르면 풀린다.
- 결제나 잠금 낱말이 있는 지시서도 한도 때문이면 Grok 으로 대체한다. 이때 경고 한 줄을 내고, 대체 사실은 `candidateOverride` 기록에 남는다.

- Claude 는 선택 프로필의 상태 줄 사용량 캐시를, Codex 는 선택 계정의 세션 기록을 읽는다. Grok 은 `grok usage --json` 을 먼저 시도하고 한도가 없으면 로컬 로그인으로 [결제 API](../../../docs/data-schema.md#grok-요금제-한도)를 조회한다. 실행 파일은 `GROK_BIN`, PATH 의 `grok`, Orca 가 설치한 `agent-runtimes/grok` 순서로 찾는다. 계정을 확인할 수 없거나 모델에 적용할 값이 없으면 `USAGE-UNKNOWN <제공자> <이유>` 한 줄을 내고 그 후보를 이용한다.
- 바꿔 띄울 때는 `LAUNCH-EFFECTIVE` 와 실행 이력의 `candidateOverride` 에 처음 선택, 실제 실행 설정, 건너뛴 모델마다의 한도 사유를 남긴다. 한도로 바뀐 리뷰 제공자가 구현 제공자와 같으면 리뷰 요약에 `같은 제공자 리뷰(한도)` 를 붙인다.
- 직접 고른 모델과 새로 띄우는 `--task` 재시도, `orch worker relaunch` 도 확인한다. `--terminal` 이어 쓰기와 `orch worker resume` 은 같은 세션을 이어 쓴다.
- `routing.usage_boost`나 `routing.challengers`가 설정에 남아 있으면 지우라고 안내한다.

같은 등급 표는 시작 전 모델 검사와 시작 뒤 한도 알림에서도 쓴다. 같은 계열이면 세대가 달라도 그 줄을 쓴다. 출처와 계정 확인은 [모델 사용 한도 회피 설계](../../../docs/features/exhausted-model-avoid/design.md)가 설명한다.

### 새 모델과 새 세대

**표의 모델은 계열을 가리킨다. 같은 계열의 새 세대가 나오면 표를 고치기 전부터 `launch-worker` 가 새 세대로 띄운다.**
계열은 Codex 가 `gpt-<세대>-<계열>` 의 계열(`sol`, `terra`, `luna`, `astra`), Claude 가 `opus`, `sonnet`, `haiku`, `fable` 이다. 코디네이터는 지시서에 표의 값을 그대로 적는다. 옛 세대가 적힌 지시서도 거절하지 않는다.

- Codex: 띄울 때 Orca 가 새 worker 에 쓸 계정의 `codex debug models` 에 같은 계열의 더 높은 세대가 그 effort 를 지원하면 그 세대로, 적힌 모델을 받지 못하면 받을 수 있는 같은 계열 최신으로 그 띄우기만 바꾼다. effort 는 행의 값 그대로다.
- `outside` 로 모델을 정한 지시서는 세대를 바꾸지 않는다. 다만 고른 Codex 모델에 같은 계열의 새 세대가 있으면 `MODEL-OUTDATED <옛> → <새>` 로 거절한다. 지시서를 새 세대로 고친다. worker 계정이 새 세대를 받지 못할 때만 옛 세대를 고를 수 있고, 그 이유가 `effective.generation` 에 남는다. 모델 목록을 읽지 못해도 감지 기록이 새 세대를 알면 거절한다.
- 원격 worker(`--on`, `--environment`, `--pairing-code`)는 이 머신의 Codex 목록으로 세대를 바꾸거나 모델을 검사하지 않는다.
- Claude: `claude-<계열>-<세대>` 를 계열 이름으로 넘긴다. Claude Code 가 그 계열의 최신 모델로 띄운다. 띄우기 기록의 model 에는 worker 세션이 실제로 쓴 모델 ID 가 남는다.
- 기록: 바꾸면 `LAUNCH-EFFECTIVE` 와 띄우기 기록의 `effective.generation` 에 바꾸기 전, 바꾼 뒤, 이유를 남긴다. 판정은 `scripts/lib/accounts/model-generation.ts` 머리 주석이 소유한다.
- 감지: 상주 루프가 하루 한 번 `codex debug models` 를 읽는다. 첫 목록을 기준점으로 두고, 그 뒤에 나타난 현재 세대 모델을 저장소마다 한 번 보드의 decide 항목 「새 모델 <모델>」 과 `MODEL-NEW <모델> <설명>` 으로 알린다. 표의 행이 옛 세대를 가리키면(띄울 때와 같은 기준) 루프가 행마다 `MODEL-TABLE-STALE <행> <옛> → <새>` 를 한 번 보내고, 새 세대마다 보드에 「모델 표를 <새> 로 바꿀 때」 항목을 하나 더한다. 루프는 표를 고치지 않는다. 코디네이터가 작은 worker 로 이 표를 고치는 PR 을 낸다. 기록과 판정은 `scripts/loop/model-watch.ts` 머리 주석이 소유한다.
- 낡은 Codex CLI: CLI 가 낡으면 새 세대가 목록에 나오지 않는다. `orch doctor` 가 `CODEX-OUTDATED <설치> <최신>` 과 다음 줄의 갱신 명령으로 알린다. Orca 계정 폴더처럼 `CODEX_HOME` 의 `packages` 가 링크면 `codex update` 가 설치 방식을 찾지 못하므로, 링크 대상의 부모를 준 `CODEX_HOME=<실제 설치 폴더> codex update` 를 낸다. 갱신은 사용자가 한다.

### 같은 일 두 모델 비교

**같은 계열의 새 세대가 아닌 새 모델은 같은 지시서를 지금 모델과 함께 맡겨 비교한 뒤, 사용자가 승인해야 이 표에 넣는다.**
코디네이터가 [`model-compare.md`](model-compare.md) 의 절차대로 행마다 5건을 맡기고, 숨긴 리뷰와 세 머지 전 검사로 판단한다. 기록은 [evidence](../../../docs/features/orch-routing/evidence.md) 의 「같은 일 두 모델 비교」 절에 쌓는다.

### 실측 기록

PR 마다 실측을 쌓는다. 기록 형식은 스펙 [「기록 항목」](../../../docs/features/orch-routing/spec.md) 을 따른다.

- **기록.** `<orch 루트>/state/routing-log.jsonl` 에 PR 하나당 JSON 한 줄이다. `finish-pr` 와 `cleanup-sweep` 이 쓴다. 토큰만 남기고 금액은 집계 때 계산한다.
- **집계.** `orch routing report --repo "$REPO" --since YYYY-MM-DD --full`. 같은 행의 모델을 크기 구간별로 나란히 보려면 `--compare` 를 더한다. 읽는 법과 비용 추정 규칙은 `routing-report.ts` 와 `lib/usage/routing-report.ts` 머리 주석이 소유한다.
- **단가.** 비용은 [`model-prices.md`](model-prices.md) 의 단가표로 계산한다. 표에 없는 모델의 비용은 "단가 없음" 이다. 단가가 바뀌면 그 표를 PR 로 고친다.
- **작업별 비용.** `orch routing tasks --repo "$REPO"` 가 PR 마다 토큰과 API 환산 비용을 낸다.
- **로컬 화면.** `orch dashboard [--port N]` 이 127.0.0.1 에 읽기 전용 화면(개요, 모델 추천, 작업 목록, 토큰 절약 진단)을 띄운다. 작업 목록의 모델 카드에서 작업당 평균 비용과 크기별 실측을 비교하고, 제목을 눌러 실행 내역과 처리 로그를 본다. 코디네이터 토큰은 토큰 절약 진단에서 본다. 서버 동작은 `dashboard/orch-dashboard.ts` 머리 주석이 소유한다.
- **추천.** `orch routing recommend --row <행>`와 모델 추천 탭에서 하루 스냅샷의 입력 크기별 실측, 순위, 배정 비율, 기본 후보 변경 이력을 확인한다. 지시서에 공동 1위 밖의 후보를 고르면 `spec-lint`가 선택 이유를 남기도록 안내한다. 실제 띄우기는 기존 계정 한도 검사에 따라 실행 후보를 정한다. [공통 실측과 순위 결과](../../../docs/features/fair-model-compare/design.md#공통-실측과-순위-결과)
- **다시 보는 주기.** 기록이 한 행에 열 건 쌓이거나 한 달이 지나면 행별로 모아 이 표의 후보와 effort 를 다시 본다. 수치마다 측정일과 표본 수를 함께 적는다

## Codex 에 넘기는 방법

`~/.codex/config.toml` 의 `model` 은 대화형 codex 의 기본값이라, 그대로 넘기면 모든 Task 가 같은 모델로 돈다.
`--model` 과 `--effort` 를 함께 넘긴다.
고를 수 있는 모델과 effort 목록은 아래 명령으로 본다.

```bash
codex debug models | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); for (const m of d.models) if (m.visibility==='list') console.log(m.slug, '|', m.description, '|', m.supported_reasoning_levels.map(l=>l.effort).join(','))"
```

`~/.codex/models_cache.json` 은 읽지 않는다. 대화형 codex 를 띄울 때만 갱신돼 새 모델이 빠진다.
기본 service tier 가 `priority`(Fast)일 수 있고, Fast 는 사용량이 늘어난다. 실제 적용 값은 `worker-start` 응답의 `launch.effective` 로 확인한다.
`~/.codex/config.toml` 에 `[shell_environment_policy] inherit = "core"` 가 있으면 Codex 셸에서 `SSH_AUTH_SOCK` 이 빠져 worker 의 `git push` 가 `Permission denied (publickey)` 로 막힌다. `launch-worker` 가 `--agent codex` 일 때 그 워크트리에만 걸리는 `core.sshCommand` 를 둔다(사용자가 정한 값은 덮지 않는다. 판정은 `launch-worker.ts` 머리 주석이 소유한다).

worker 가 시작 직후 출력 없이 실패하면 [`launch.md`](launch.md) 의 「시작 직후 실패」 를 따른다.
