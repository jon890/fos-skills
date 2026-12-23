# 2. 에이전트 고르기

**일의 내용으로 행을 고르고, 그 행의 후보와 이유를 지시서에 적는다. `launch-worker` 는 이 조합을 기준으로 띄운다.**
에이전트·모델·effort 가운데 하나라도 행의 후보와 다르면 `worker` 칸의 `outside` 에 이유를 적는다. 사용자가 지정한 경우도 같다. 사용 한도는 적지 않는다. 띄우기가 [한도 표](#사용-한도에-걸렸을-때)로 바꾸고 이유를 남긴다.
줄의 형식은 [`spec-writing.md`](spec-writing.md) 의 「넣을 것」 이 소유한다. 명령 예시는 고른 값을 `$AGENT`, `$MODEL`, `$EFFORT` 변수로 받는다.
선택 근거와 실측은 [evidence.md](../../../docs/features/routing/model-measurement/evidence.md), 사용자 결정은 [worker 모델 선택 스펙](../../../docs/features/routing/worker-model-choice/spec.md) 에 둔다.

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
| `simple-apply` | 정해진 문구나 줄만 바꾸는 문서 수정, 설정 한 줄, 리뷰 지적 단순 반영 | `claude` `claude-sonnet-5-6` `low` | 사용자 결정(2026-12-22), 성능이 낮은 모델을 뺐다 |
| `design` | 일반 기능의 technical-design, spec 인터뷰, 문단이나 규칙을 새로 쓰는 문서 일 | `codex` `gpt-6.2-sol` `medium` | $3.56 대 Claude $6.65. Claude 는 품질 하한 미달 |
| `hard-design` | 어려운 디버깅, 계약 설계, 데이터 마이그레이션 | `codex` `gpt-6.3-astra` `medium` | 사용자 결정(2026-12-16) |
| `impl-hard` | 여러 모듈에 걸친 큰 구조 정리처럼 정말 어려운 구현 | `codex` `gpt-6.3-astra` `medium` | 사용자 결정(2026-12-16) |
| `visual` | 화면이나 이미지를 보고 판정, 브라우저나 앱 조작 | `claude` `claude-sonnet-5-6` `low` | 실측 없음. 기존 1순위 유지 |
| `ui-design` | 화면과 보고서의 UI 시안, 화면 구성 설계 | `claude` `claude-opus-5-6` `high` | 머지율과 비용으로 디자인 품질을 재기 어려워 사용자 결정(2026-12-16) |
| `review` | 리뷰와 검증 | `claude` `claude-sonnet-5-6` `high` / `codex` `gpt-6.2-sol` `medium` | 구현한 쪽과 다른 제공자를 고르고, 구현 모델보다 낮으면 [등급 표](#모델-등급)에서 올린다 |
| `security-review` | 공격 경로를 재현하는 보안 리뷰 | `claude` `claude-sonnet-5-6` `high` | Claude 만 고르고, 구현 모델보다 낮으면 [등급 표](#모델-등급)의 Claude 로 올린다 |

- 행과 다른 조합을 쓸 이유가 있으면 `worker.outside: "<이유>"` 를 적는다. effort 를 바꾸거나 Opus high 이상, ultra 를 고르는 것도 같다. 화면 시안을 만드는 일은 `ui-design` 행이다.
- 저장소 설정 `routing.pins` 는 행마다 조합 하나를 고정한다. 모델 인자를 생략한 신규 작업은 [하루 스냅샷](../../../docs/features/routing/model-measurement/design.md#띄울-때의-추첨)의 비율로 추첨할 수 있다.
- **결제와 잠금 경로의 일에는 Grok 을 고르지 않는다.** 결제 경로 작은 수정에서 Grok 이 잠금 순서 교착을 놓쳤다(2026-12-07).
- **사용자 인터뷰와 스펙을 쓰는 `spec` 단계에는 Grok 을 고르지 않는다.** 목표와 먼 결정을 여러 번 묻고 위임받은 내용도 다시 물었다(사용자 결정 2026-12-17, [실측 기록](../../../docs/features/routing/model-measurement/evidence.md#2026-12-17-grok-의-spec-단계-실측)).
- 원격 조회가 필요한 일은 `claude` 로 고르고 `worker.outside` 에 이유를 적는다.
- 기본 effort 는 `기본` 이라고 적고 `--effort` 를 생략한다.

### 리뷰 제공자

리뷰 worker 는 결과를 만든 worker 와 다른 제공자 하나로 정한다. 문서 일의 리뷰도 같다. 보안 리뷰는 구현 제공자와 관계없이 Claude 로 한다.
**리뷰 모델은 구현 모델과 같은 등급 이상이다(사용자 결정 2026-12-18).** 등급은 [모델 등급](#모델-등급) 표가 정하고, 다른 제공자를 먼저 고르는 규칙은 그 안에서 지킨다.
예외로 4등급 구현의 리뷰는 3등급인 Claude Opus 5.6 `high` 도 받는다(사용자 결정 2026-12-22).
`orch spec review <PR>` 가 구현 이력을 보고 제공자와 모델을 채운다. `orch worker launch` 는 구현 모델보다 낮은 리뷰 모델을 거절한다. 일부러 낮출 때만 `--grade-ack "<이유>"` 를 준다. 구현 이력이 없다는 경고가 나오면 코디네이터가 직접 확인한다.
plan 의 critic, [독립 리뷰](independent-review.md) 하위 에이전트, worker 의 verify 검토는 worker 와 같은 제공자로 돈다. 다른 제공자의 리뷰는 지시서에 적은 PR 과, 독립 리뷰가 없어 [완료 검증](verification.md#리뷰는-설정한-결과로-본다)이 리뷰 worker 를 정한 PR 에만 띄운다.

### 모델 등급

리뷰 모델이 구현 모델보다 낮은지 이 표로 정한다. 숫자가 클수록 높고, `scripts/lib/accounts/model-grade.ts` 가 이 표를 읽는다.
effort 를 적은 모델은 그 effort 이상일 때 그 등급이다. 같은 계열의 새 세대는 같은 등급으로 본다. 새 계열을 다른 표에 넣을 때 이 표에도 넣는다.
「리뷰 후보」 칸의 모델은 그 줄 등급 구현의 리뷰에서 등급이 낮아도 거절하지 않는다. 시작 전 검사, 한도 대체, 다시 띄우기가 같은 규칙을 쓴다.

| 등급 | 모델 | 리뷰 후보 |
| --- | --- | --- |
| 4 | Claude Fable 5.2, `gpt-6.3-astra` | `claude` `claude-opus-5-6` `high` / `codex` `gpt-6.3-astra` `medium` |
| 3 | Claude Opus 5.6, `gpt-6.2-sol` `high`, `grok` `grok-4.7` `high` | `claude` `claude-opus-5-6` `high` / `codex` `gpt-6.2-sol` `high` |
| 2 | Claude Sonnet 5.6, `gpt-6.2-sol` | `claude` `claude-sonnet-5-6` `high` / `codex` `gpt-6.2-sol` `medium` |

아래 한도 표의 같은 등급 대응은 한도에 걸렸을 때 볼 순서라 이 표보다 낮은 모델도 들어 있다. 리뷰를 바꿔 띄울 때는 그 순서에서 구현 모델보다 낮은 것을 뺀다.

### 사용 한도에 걸렸을 때

**한도 때문에 사용자에게 묻지 않는다. 다음 제공자로 띄우고 결과만 알린다(사용자 결정 2026-12-18).** 기본 순서는 Codex, Claude, Grok 이다. Grok 은 Codex 와 Claude 가 모두 한도일 때만 쓰는 마지막 대체이고, 비교 후보와 추첨에는 넣지 않는다(사용자 결정 2026-12-22).
지시서와 오버레이에는 한도 사정을 적지 않는다. 지시서에는 일에 맞는 행의 후보를 적고, 소진된 제공자를 건너뛰는 일은 띄우기가 맡는다.

실행 중인 worker 가 한도에 걸리면(`WORKER-LIMITED`) 아래 차례로 넘긴다.

1. 남은 커밋과 변경을 보고 지시서에 재개 절을 쓴다.
2. `orch worker relaunch --dispatch <id>` 를 부른다. 방금 걸린 제공자와 이 Run 에서 앞서 걸린 제공자를 건너뛰고 아래 표의 다음 제공자로 같은 워크트리에서 띄운다([`launch.md`](launch.md) 「다른 모델로 다시 띄우기」).
3. 무엇으로 바꿔 띄웠는지 사용자에게 한 줄로 알린다.
4. `USAGE-LIMIT` 과 함께 거부되면 쓸 제공자가 없는 것이다. 이때만 제공자마다 풀리는 시각을 사용자에게 알린다.

worker 가 저장소의 로컬 실제 검증 단계(실제 모델을 부르는 스택)에서 그 제공자의 한도에 걸릴 때도 묻지 않는다. 공통 지시서 틀의 `provider-limit-fallback` 규칙대로 한도가 남은 제공자로 바꿔 이어 가고, 바꾼 제공자와 모델을 PR 본문 검증 절에 적는다. 쓸 제공자가 없을 때만 코디네이터에게 알린다. 제공자를 바꾸는 방법은 저장소 오버레이와 문서가 갖는다.

사용자가 계정을 바꿨거나 한도가 풀렸으면 `orch worker resume --dispatch <id>` 로 앞 세션을 이어 갈 수 있다. `LIMIT-CHECK <제공자>` 알림은 줄 끝의 `다음:` 을 따른다(`orch worker limit-clear --help`).

시작 전 자동 대체는 같은 등급 대응 칸을 순서대로 읽는다. 한 단계 아래 칸은 코디네이터가 모델을 직접 고를 때만 쓴다.

| 걸린 모델 | 같은 등급 대응 | 한 단계 아래 |
| --- | --- | --- |
| Claude Opus 5.6 | `gpt-6.2-sol` `high`, `gpt-6.2-sol` `medium`, `grok` `grok-4.7` `high` | Claude Sonnet 5.6 |
| `gpt-6.2-sol` `high` | Claude Opus 5.6, `grok` `grok-4.7` `high` | `gpt-6.2-sol` `medium` |
| `gpt-6.2-sol` `medium` | Claude Sonnet 5.6 `high`, `grok` `grok-4.7` `high` | 없음. 한도가 풀릴 때까지 기다린다 |
| Claude Sonnet 5.6 | `gpt-6.2-sol`, `grok` `grok-4.7` `high` | 없음. 한도가 풀릴 때까지 기다린다 |
| `gpt-6.2-sol` `low` | Claude Sonnet 5.6, `grok` `grok-4.7` `high` | 없음. 한도가 풀릴 때까지 기다린다 |
| `gpt-6.2-sol` | Claude Sonnet 5.6, `grok` `grok-4.7` `high` | 없음. 한도가 풀릴 때까지 기다린다 |
| Claude Fable 5.2 | `gpt-6.3-astra` `medium`, `gpt-6.2-sol` `medium`, Claude Opus 5.6 `medium`, `grok` `grok-4.7` `high` | Claude Sonnet 5.6 |
| `gpt-6.3-astra` | Claude Fable 5.2, `grok` `grok-4.7` `high` | Claude Opus 5.6 |

`orch worker relaunch` 에 조합을 직접 줄 때만 지시서의 `worker` 칸에 반영하고 `outside` 에 이유를 적는다.
띄우기의 한도 확인과 대체 순서는 `scripts/lib/accounts/` 가 정하고 결과는 `LAUNCH-EFFECTIVE` 줄로 본다. 모델 사용 한도 회피의 근거는 [설계](../../../docs/features/routing/usage-limit/design.md)에 있다.

- 기능 단계에 `spec` 이 있는 지시서는 한도 대체에서도 Claude 를 먼저, Grok 을 마지막에 본다. 결제나 잠금 낱말이 있는 지시서도 한도 때문이면 Grok 으로 대체하고 경고한다.
- 한도로 바뀐 리뷰 제공자가 구현 제공자와 같으면 리뷰 요약에 `같은 제공자 리뷰(한도)` 를 붙인다.
- `USAGE-DEPLETED codex` 는 한도가 풀린 것을 확인한 뒤 `orch worker limit-clear codex` 로 푼다.

### 새 모델과 새 세대

**표의 모델은 계열을 가리킨다. 같은 계열의 새 세대가 나오면 표를 고치기 전부터 `launch-worker` 가 새 세대로 띄운다.**
계열은 Codex 가 `gpt-<세대>-<계열>` 의 계열(`sol`, `astra` 등), Claude 가 `opus`, `sonnet`, `fable` 등이다.
Haiku, `luna`, `terra` 계열은 성능이 낮아 표와 비교 후보군에서 뺐다(사용자 결정 2026-12-22). `outside` 로 직접 고르는 것은 막지 않는다. 코디네이터는 지시서에 표의 값을 그대로 적는다. 옛 세대가 적힌 지시서도 거절하지 않는다.

- `outside` 로 정한 모델은 세대를 바꾸지 않는다. 고른 Codex 모델에 새 세대가 있으면 `MODEL-OUTDATED` 로 거절하므로 지시서를 고친다.
- 상주 루프가 `MODEL-TABLE-STALE` 을 알리면 코디네이터가 작은 worker 로 이 표를 고치는 PR 을 낸다. 루프는 표를 고치지 않는다.
- Claude 의 새 세대 알림(`MODEL-TABLE-STALE` 에 `바꿀 곳:` 이 있다)이면 표와 함께 적힌 지금 세대 값과 단가표도 같은 PR 에서 고친다.
- `CODEX-OUTDATED` 의 갱신은 사용자가 한다.
- 세대 판정은 `scripts/lib/accounts/model-generation.ts`, 새 모델 감지는 `scripts/loop/model-watch.ts` 머리 주석이 설명한다.

### 같은 일 두 모델 비교

**같은 계열의 새 세대가 아닌 새 모델은 같은 지시서를 지금 모델과 함께 맡겨 비교한 뒤, 사용자가 승인해야 이 표에 넣는다.**
코디네이터가 [`model-compare.md`](model-compare.md) 의 절차대로 행마다 5건을 맡기고, 숨긴 리뷰와 세 머지 전 검사로 판단한다. 기록은 [evidence](../../../docs/features/routing/model-measurement/evidence.md) 의 「같은 일 두 모델 비교」 절에 쌓는다.

### 실측 기록

PR 마다 토큰을 `<orch 루트>/state/routing-log.jsonl` 에 쌓는다. 기록 형식은 설계 [「기록 항목」](../../../docs/features/routing/model-measurement/design.md) 을 따른다.
`orch routing report`, `tasks`, `recommend` 와 `orch dashboard` 로 본다(옵션은 각 `--help`). 비용은 [`model-prices.md`](model-prices.md) 의 단가표로 계산하고 단가가 바뀌면 그 표를 PR 로 고친다.
기록이 한 행에 열 건 쌓이거나 한 달이 지나면 행별로 모아 이 표의 후보와 effort 를 다시 본다. 수치마다 측정일과 표본 수를 함께 적는다.

## Codex 에 넘기는 방법

`--model` 과 `--effort` 를 함께 넘긴다. 넘기지 않으면 `~/.codex/config.toml` 의 대화형 기본 모델로 돈다.
고를 수 있는 모델과 effort 는 아래 명령으로 본다. `~/.codex/models_cache.json` 은 새 모델이 빠지므로 읽지 않는다.

```bash
codex debug models | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); for (const m of d.models) if (m.visibility==='list') console.log(m.slug, '|', m.description, '|', m.supported_reasoning_levels.map(l=>l.effort).join(','))"
```

기본 service tier 가 `priority`(Fast)면 사용량이 늘어난다. 실제 적용 값은 `worker-start` 응답의 `launch.effective` 로 확인한다.
시작 직후 출력 없이 실패하면 [`launch.md`](launch.md) 의 "시작 직후 실패" 를 따른다.
