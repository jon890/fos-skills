# worker 모델 선택 기술 설계

확인된 [기능 스펙](spec.md)을 구현 PR 두 개로 나눈다. 첫 PR부터 지시서가 새 실행의 시작 조합을 정한다. 둘째 PR은 Grok의 한도를 읽어 기존 시작 전 한도 검사에 연결한다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `launch-worker`가 공용 판독 결과를 실행 인자에 채우고, 직접 준 인자도 같은 값인지 확인한다. 교대 없이 그 조합으로 기존 세대 확인과 시작 전 검사를 시작한다. |
| REQ2 | 모델 표의 행마다 순서가 있는 에이전트, 모델, effort와 선택 기준을 둔다. `selection.ts`가 표를 읽어 lint와 launch에 같은 후보 판정을 준다. |
| REQ3 | `small-fix`, `simple-apply`, `review`에 `grok grok-4.7 high`를 추가한다. 기존 Grok 시작 경로로 넘긴다. |
| REQ4 | 나머지 행의 후보는 기존 조합을 유지한다. 보안 리뷰 후보는 Claude 한 조합이다. 행에 없는 조합은 기존 후보 밖 이유 검사로 처리한다. |
| REQ5 | 지시서 검사가 Grok 선택과 본문의 결제와 잠금 낱말을 함께 발견하면 첫 위치에서 경고 한 줄을 낸다. |
| REQ6 | `worker.prefer_provider`를 옛 설정 키로 받고 새 시작 때 삭제 안내 한 줄을 낸다. 실제 실행 조합은 지시서에서 얻는다. |
| REQ7 | `orch spec review`가 실행 이력에서 구현 제공자를 읽고, 리뷰 행에서 생성에 쓸 제공자와 조합을 고른다. |
| REQ8 | 첫 PR은 Grok 한도를 미확인으로 보고한다. 둘째 PR은 공식 CLI의 요금제 조회 결과를 공통 한도 자료로 바꾸고, 시작 뒤 한도 확인 알림에도 Grok을 연결한다. |
| REQ9 | 둘째 PR은 Grok에서 행의 다른 후보로, Codex와 Claude에서는 기존 같은 등급 대응을 거쳐 행의 Grok 후보로 대체할 수 있다. 한도 대체로 결제와 잠금 작업에 Grok이 정해지면 경고와 기록을 남긴다. |

## 책임과 경계

### 첫 PR. 지시서 선택과 교대 제거

| 경계 | 바꿀 곳과 지울 것 |
| --- | --- |
| 후보 목록 | [모델 표](../../../skills/orch/references/agent-selection.md#모델)의 행에 조합을 명시하고, [선택 판정](../../../skills/orch/scripts/lib/selection.ts)의 `modelPolicies`가 이를 표 순서대로 읽는다. `turnPolicy`, `acceptsTurnCandidate`, `alternates`와 [한도 표 판독](../../../skills/orch/scripts/lib/limit-table.ts)의 `gradeCandidates` 및 교대 등급 열을 제거한다. `limitRowOf`의 같은 등급 대응과 [모델 감지](../../../skills/orch/scripts/loop/model-watch.ts)의 `modelRows` 연결은 유지한다. |
| 지시서 검사 | [공용 판독기](../../../skills/orch/scripts/lib/spec.ts)의 `selectionsOf`가 YAML과 옛 줄 형식을 같은 선택 값으로 읽는다. [spec-lint](../../../skills/orch/scripts/spec/spec-lint.ts)는 후보 밖 오류와 결제와 잠금 경고를 기존 오류와 경고 출력에 각각 넣는다. 실행 쪽은 이미 lint 출력을 전달하므로 직접 선택 경고를 한 번만 보여 준다. |
| 띄우기 | [launch-worker](../../../skills/orch/scripts/worker/launch-worker.ts)의 `fillSelectionDefaults`와 `selectionReject`를 공용 판독기에 연결하고, 같은 행의 다른 조합을 인자로 허용하던 예외를 제거한다. `decideSettings`에서 차례 예약, 선호 제공자 적용, 차례 전달 인자와 교대 경고를 걷어낸다. 같은 등급 대체, 세대 확인, Codex hook 신뢰 확인은 기존 경계를 사용한다. [relaunch-worker](../../../skills/orch/scripts/worker/relaunch-worker.ts)는 사전 검사 뒤 기존 dispatch를 교체하는 순서를 유지하고, 사전 검사에서 최종 호출로 예약한 차례를 넘기는 부분을 제거한다. |
| 설정과 이력 | [model-turn.ts](../../../skills/orch/scripts/lib/model-turn.ts)와 차례 전용 테스트를 제거한다. [설정 스키마](../../../skills/orch/scripts/core/config-schema.ts)의 `worker.prefer_provider`는 `routing.usage_boost`와 같은 옛 키로 표시하고 값의 허용 목록 검사를 제거한다. [설정 판독](../../../skills/orch/scripts/core/config.ts)에서 옛 키를 허용해, 값이 남아 있는 설정을 읽고 사용자가 그 키를 지울 수 있게 한다. [실행 이력](../../../skills/orch/scripts/lib/launched.ts)은 옛 `alternation.from`을 계속 읽는다. 새 `LAUNCH-EFFECTIVE`와 새 띄우기 기록의 교대 필드 작성은 제거한다. |
| 리뷰 생성 | [리뷰 명령](../../../skills/orch/scripts/spec/review-spec.ts)과 [리뷰 선택](../../../skills/orch/scripts/lib/review-spec.ts)이 Grok 구현 이력을 받는다. `implementerOf`의 실제 제공자 우선 규칙을 쓰고, `reviewerFor`는 Codex와 Claude의 상대 제공자나 Grok 구현의 첫 비Grok 후보를 리뷰 행에서 찾는다. 이력이 없는 PR에 쓰는 `--impl-agent`도 Grok을 받는다. 모델과 effort는 선택 결과에서 가져오고 그 값으로 이유를 쓴다. |
| 규칙 문서 | 모델 표와 [시작 안내](../../../skills/orch/references/launch.md), [설정과 출력 계약](../../data-schema.md), [orch 실행 절차](../../../skills/orch/SKILL.md)에서 차례 안내를 걷어낸다. [교대 스펙](../model-alternation/spec.md)과 [설계](../model-alternation/design.md)에는 대체 안내를 붙이고, 당시 결정과 검증은 보존한다. [한도 회피 설계](../exhausted-model-avoid/design.md)의 현재 선택 규칙 링크를 이 설계로 바꾼다. |

### 둘째 PR. Grok 한도 조회와 대체

| 경계 | 바꿀 곳과 지울 것 |
| --- | --- |
| 한도 자료 | [launch-limits.ts](../../../skills/orch/scripts/lib/launch-limits.ts)에 Grok 판독기를 연결하고 첫 PR의 미지원 응답을 실제 조회로 바꾼다. 새 Grok 판독기가 명령 실행과 응답 해석을 맡는다. [worker-account.ts](../../../skills/orch/scripts/lib/worker-account.ts)의 Claude와 Codex 계정 조회와 한도를 확인할 수 있는 제공자 집합을 구분한다. |
| 대체 선택 | `launch-worker`가 요청 조합과 순서가 있는 대체 후보를 만들고, [model-limits.ts](../../../skills/orch/scripts/core/model-limits.ts)의 `chooseWithinLimits`가 소진 여부를 판정한다. Grok을 추가하는 후보 경로는 한도 대체에서만 쓴다. 한도로 Grok이 정해지면 첫 PR의 결제와 잠금 문구 탐지를 재사용한다. |
| 시작 뒤 한도 확인 | [sessions.ts](../../../skills/orch/scripts/lib/sessions.ts)의 화면과 구조화 오류 판독에서 Grok의 실제 소진 문구를 확인하고, 기존 판정이 놓치는 문구만 추가한다. [stalls.ts](../../../skills/orch/scripts/loop/steps/stalls.ts)가 dispatch의 실제 제공자를 [worker-limited.ts](../../../skills/orch/scripts/lib/worker-limited.ts)에 넘긴다. [step-ready.ts](../../../skills/orch/scripts/loop/steps/step-ready.ts)와 `orch worker limit-clear`는 이미 Run과 제공자 문자열로 동작하므로 이 경로를 쓴다. |
| 규칙 문서 | [한도 회피 스펙](../exhausted-model-avoid/spec.md)과 설계의 적용 제공자와 자료 출처, 모델 표의 대체 순서와 [한도 확인 절차](../../../skills/orch/references/replying.md#사용-한도-확인-알림)를 실제 구현에 맞춘다. [옛 사용량 라우팅](../usage-routing/design.md)은 이미 한도 회피로 대체됐다. 남은 `routing.usage_boost` 삭제 안내를 유지한다. |

## 인터페이스와 데이터

- 행의 후보는 `agent`, `model`, `effort` 조합을 표의 순서대로 읽는다. 행 후보 판정에는 기존 Claude와 Codex 계열 비교를 쓰고 Grok은 모델 ID로 비교한다. `기본`은 선택 값으로 읽고 실행에는 `--effort`를 생략한다. [지시서 형식의 전환 규칙](../spec-frontmatter/design.md#실패와-일관성)은 그대로 적용한다.
- 결제와 잠금 탐지는 [스펙의 낱말 목록](spec.md#결정)을 쓴다. 프론트매터의 `body`와 시작 줄 번호, 옛 지시서의 본문을 공용 판독기에서 가져와 코드 블록을 제외한다. 한국어는 조사나 합성어가 붙어도 찾고, 영어는 대소문자를 무시하며 낱말 경계에서 찾는다. 직접 선택 경고는 lint에서, 한도 대체 경고는 최종 조합이 정해진 뒤 launch에서 한 줄씩 낸다.
- 첫 PR은 Grok을 평가할 때 `USAGE-UNKNOWN grok 한도 조회를 아직 지원하지 않는다`를 기존 판정 출력으로 한 번 알린다. Claude와 Codex의 기존 같은 등급 한도 대체는 계속 실행한다. 둘째 PR에서 처음 조합이 Grok이면 원래 작업 행의 Codex와 Claude 후보를 표 순서로 검사한다. 처음 조합이 Codex나 Claude면 기존 한도 표 순서로 확인한 뒤 원래 행의 Grok 후보를 마지막에 넣는다. 행 후보를 쓸 때는 그 후보의 effort를 쓴다. 기존 한도 표에서 대응 effort가 비어 있으면 현재 방식대로 요청 effort를 쓴다.
- 한도 때문에 바뀐 조합은 기존 `candidateOverride`에 기록한다. `from`은 지시서 선택이고 최상위 실행 값은 실제 선택이다. 결제와 잠금 경고가 함께 난 실행도 이 기록으로 대체 모델과 한도 이유를 확인할 수 있다. 리뷰가 한도 대체로 구현과 같은 제공자로 실행되면 [기존 리뷰 표식](../exhausted-model-avoid/design.md#선택과-기록)을 붙인다.

### Grok 조회 실측

2026-12-07에 Grok Build 1.0.104로 확인했다. `grok usage --help`는 세션 ID를 생략하면 요금제 한도를 조회하고, `--json`을 주면 JSON으로 출력한다고 안내한다. `grok usage --json`은 기본 상태와 별도 소켓의 백그라운드 서비스 실행 중 모두 종료 코드 1과 `Run /usage inside grok instead` 안내를 반환했다. 대화형 `/usage`에서는 모델 호출 없이 주간 한도 사용률 100%와 `Resets: December 8, 10:01` 표시를 확인했다. [Grok Build 공식 문서](https://docs.grok.com/build/overview)

Grok CLI 2.0.6 통합판의 공개 실측에는 `status: "ok"`, `period: "weekly"`, 백분율 숫자 `usedPercent`, 시간대가 있는 `resetsAt`이 나왔다. 판독기는 확인된 성공 응답의 기간과 사용률을 `LimitWindow`의 `label`과 `used`로 옮기고, 초기화 시각을 epoch 밀리초로 바꾼다. 필요한 값이 빠졌거나 유효하지 않으면 미확인으로 처리한다. [통합판 성공 응답](https://github.com/stablyai/orca/issues/54210#issuecomment-7324780551)

둘째 PR 구현 중(2026-12-07) worker 실행 환경에서 다시 확인했다. Orca가 설치한 Grok Build 1.0.104(`agent-runtimes/grok/1.0.104`)는 백그라운드 서비스가 없는 상태에서 같은 종료 코드 1과 안내를 냈다. 판독기는 이 응답을 `USAGE-UNKNOWN grok grok usage 가 요금제 한도를 내지 않았다(종료 코드 1)`로 처리하고, 통합판의 성공 응답 꼴은 테스트의 가짜 명령으로 검증한다.

둘째 PR은 worker가 사용할 실제 실행 환경에서 `grok usage --json`의 성공을 재현한다. 계정 내용과 실측 수치를 제거한 응답 예시를 테스트에 둔다. `/usage` 화면은 사람이 재확인할 때 쓴다. 콘솔에 보이는 현지 시각이나 세션 토큰 사용량으로 시작 전 한도를 추정하면 다른 결과가 나올 수 있다.

## 실패와 일관성

- 조회는 새 실행이 한도를 평가할 때만 하고 한 번의 판정에서 같은 Grok 요금제 조회 결과를 재사용한다. 실행 파일이나 세션과 같은 인증 환경을 확인할 수 없거나, 원격 시작이거나, 명령이 시간을 초과하거나 비정상 종료하거나 유효한 응답을 내지 않으면 한도 미확인으로 처리한다. 제한 시간 안에 공식 조회만 실행하고, 로그인 화면이나 모델 호출을 띄울 필요가 있는 환경도 미확인으로 처리한다. 원문 대신 이유만 `USAGE-UNKNOWN`에 남긴다.
- 공통 판정은 초기화 시각이 미래이고 사용률이 100% 이상이거나 소진 표시가 있는 창을 소진으로 본다. 후보가 모두 소진됐으면 기존 모델별 초기화 안내로 실제 시작 전에 멈춘다. 계정 변경을 확인할 수 있는 기존 시작 경로에서는 재확인 뒤 다시 계산한다.
- 새 시작과 새 dispatch를 만드는 재시도와 relaunch는 선택 검사부터 다시 한다. relaunch의 사전 검사가 실패하면 기존 dispatch를 유지한다. 터미널 이어 쓰기와 resume은 기존 세션을 이어 간다. 옛 실행에서 처음 선택한 조합은 기존 `alternation.from`과 `candidateOverride.from` 판독을 유지해 이어 쓰기 판정에 사용한다.
- 차례 파일과 옛 이력은 그대로 남겨 둔다. 새 실행 경로가 차례 파일을 읽거나 쓰지 않으므로 저장소 간 잠금이나 데이터 변환이 필요 없다. 새로 쓰는 이력에는 실제 조합과 세대와 한도 등 유효한 변경 사유를 남긴다.

## 검증 전략

| 구현 PR | 확인 경계 | 검증 내용 |
| --- | --- | --- |
| 첫 PR | 공용 판독과 CLI 검사 | 같은 선택을 YAML과 옛 줄 형식으로 넣어 같은 판정이 나오는지 본다. Grok 허용 행과 나머지 행, 후보 밖 이유, 잘못된 effort, 비Grok 선택, 코드 블록, 본문의 결제와 잠금 낱말, 경고 줄 번호와 종료 코드를 확인한다. |
| 첫 PR | 가짜 Orca로 시작과 이력 | 같은 지시서를 두 번 띄워 조합이 같고 교대 기록이 생기지 않는지 본다. 두 유효한 후보 가운데 지시서와 다른 조합을 CLI로 주면 거절해야 한다. 옛 선호 설정 경고, 세대 변경, 기존 한도 대체, Grok 한도 미확인, 재시도와 relaunch와 이어 쓰기, 옛 이력 판독을 확인한다. |
| 첫 PR | 리뷰 지시서 생성 | 구현 이력의 세 제공자로 리뷰를 자동 생성한다. 실제 리뷰 행의 모델과 effort를 쓰고 항상 Codex 또는 Claude를 출력하는지 확인한다. |
| 둘째 PR | 공식 CLI와 판독기 | 확인한 성공 응답, 초기화가 지난 창, 읽기 실패, 잘못된 형식, 시간 초과와 원격 입력을 재현한다. 출시 전 실제 환경에서 요금제 조회가 한 번 성공하고 공통 판정에 반영되는 것을 확인한다. |
| 둘째 PR | 가짜 Orca 시작과 루프 | 양방향 대체 순서와 effort, 미확인 후보의 실행, 모두 소진됐을 때 실제 시작 전 거절을 확인한다. 한도로 Grok이 정해진 위험 작업은 경고 한 줄과 대체 기록을 남겨야 한다. 실행 중 Grok 소진을 감지해 Run별 시간 알림을 보내고 `limit-clear grok`로 끝내는 경로를 확인한다. |

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 후보 조합 원본 | 행의 후보를 모델 표에서 바로 읽는다. 같은 등급 대체 표는 한도 검사에 쓴다. | 작성자 | 행에서 허용되는 조합과 시작 전 한도 대체 순서는 쓰는 곳이 다르다. |
| DECISION2 | 옛 설정과 기록 | 선호 키는 삭제 안내용으로 받고 교대 기록은 읽기 호환만 유지한다. | 작성자 | 옛 설정이 시작을 막지 않고 앞서 띄운 작업의 재시도와 이력 조회를 계속 지원한다. |
| DECISION3 | Grok 요금제 응답 | 공식 CLI의 성공 응답을 확보하고 판독 경계를 검증한 뒤 둘째 PR을 완료한다. 조회를 신뢰할 수 없는 환경은 미확인으로 처리한다. | 작성자 | 화면으로 한도 의미는 확인했고, 현재 실측 환경에서 자동 조회는 실패했다. |

도메인 규칙은 [스펙](spec.md#도메인-규칙-변경)을 따른다. 기존 TypeScript 실행 경계와 한도 판정을 재사용하므로 별도 서비스나 ADR 없이 설계한다. [저장소 실행 규칙](../../code-architecture.md#저장소-실행-규칙)
