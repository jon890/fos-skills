# worker 모델 선택 기술 설계

[기능 스펙](spec.md)의 설계다. 코디네이터가 지시서에 적은 모델이 규칙에 맞는지 보고, 새 세대로 맞춰 worker 를 띄우고, 새 모델을 알아채는 방법을 적는다. worker 가 커밋하는 한국어 문서를 검사하는 git 훅도 여기서 다룬다.

후보와 등급의 값은 코드의 [model-table.ts](../../../../skills/orch/scripts/core/model-table.ts)에 있다. 행, 후보, 세대, 등급 같은 말은 [스펙](spec.md#이-문서에서-쓰는-말)이 설명한다.

이 문서의 "선택 검사" 는 지시서의 `worker` 칸이 모델 표의 행과 후보에 맞는지 보는 검사다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `spec-lint` 와 `launch-worker` 가 같은 선택 검사를 부른다 |
| REQ2 | 선택 검사가 코드 블록 밖 본문에서 낱말을 찾는다 |
| REQ3 | `orch spec review` 가 구현 이력으로 고르고, 띄우기가 등급을 다시 본다 |
| REQ4 | 선택 검사와 추첨 판단이 같은 고정 값을 읽는다 |
| REQ5 | 루프의 모델 감지가 머신에 목록을 두고 저장소마다 알린다 |
| REQ6 | 띄우기가 worker 계정의 목록으로 세대를 정한다 |
| REQ7 | 띄우기와 같은 세대 판정으로 표를 본다. Claude 는 띄우기 기록의 실제 모델 ID 를 본다 |
| REQ8 | doctor 가 GitHub 최신 릴리스와 비교한다 |
| REQ9 | worker 워크트리에만 거는 git 훅이 검사기를 부른다 |
| REQ10 | 정리가 지우지 않는 별도 이력 파일에 쓴다 |

## 책임과 경계

| 모듈 | 책임 |
| --- | --- |
| [selection.ts](../../../../skills/orch/scripts/lib/spec/selection.ts) | 행과 후보, 후보 밖 이유, 고정 조합, 결제와 잠금 낱말을 판정한다 |
| [launch-worker.ts](../../../../skills/orch/scripts/worker/launch-worker.ts) | 선택 검사, 세대, 한도, 모델 검사의 차례를 갖는다 |
| [review-spec.ts](../../../../skills/orch/scripts/lib/review/review-spec.ts), [model-grade.ts](../../../../skills/orch/scripts/lib/accounts/model-grade.ts) | 리뷰 조합과 지켜야 할 등급을 정한다 |
| [model-generation.ts](../../../../skills/orch/scripts/lib/accounts/model-generation.ts) | 계열과 세대, 띄울 세대, 낡은 표 행을 판정한다 |
| [model-watch.ts](../../../../skills/orch/scripts/loop/model-watch.ts) | 하루 한 번 감지하고 알린다. 표를 고치지 않는다 |
| [commit-check.ts](../../../../skills/orch/scripts/lib/launch/commit-check.ts), [dispatch.mjs](../../../../skills/orch/githooks/dispatch.mjs) | 훅을 걸고, 검사기와 저장소의 원래 훅을 차례로 부른다 |

- 지시서 검사가 막은 것 가운데 일부는 이유를 적은 `--lint-ack` 으로 넘길 수 있다. 선택 검사는 넘기지 못한다.
- 같은 Task(터미널 관리 도구 Orca 가 세는 일 하나)를 다시 띄울 때도 `launch-worker` 를 쓴다. Orca 의 `worker-start --task` 를 직접 부르면 선택 검사와 이력을 거치지 않는다.
- 떠 있는 worker 를 이어 갈 때는 `worker 선택:` 줄로 적은 옛 형식의 지시서도 받는다. 조합을 바꿔 다시 띄울 때는 새 규칙을 따른다.

## 인터페이스와 데이터

### 세대

Codex:

- 설치된 CLI 의 모델 목록(`codex debug models`)에서 설명이 Legacy 나 Previous generation 이 아닌 모델을 현재 세대로 본다. 같은 effort 를 지원할 때만 올린다.
- 목록은 새 worker 가 쓸 계정으로 읽는다. 원격 worker 에는 이 머신의 목록을 쓰지 않고, 목록을 읽지 못한 것과 같게 다룬다.

Claude:

- Claude Code 는 계열 이름을 받으면 최신 모델로 띄운다(2026-11-20 실측, 2.1.329). 실제 ID 는 세션의 첫 응답에서 읽는다. 따로 불러 확인하면 한 번에 약 $0.74 가 든다.
- 어느 세션이 그 worker 의 것인지 하나로 정하지 못하면 실제 ID 를 비운다. 표의 ID 를 새 세대의 근거로 쓰지 않는다.
- 모델을 `opus` 같은 계열 이름으로만 남긴 옛 띄우기 기록은 5.5 세대로 읽는다(Fable 은 5.2). 5.6 의 실적과 합치지 않기 위해서다.

### 리뷰

여러 모델이 만든 PR 은 가장 높은 구현 등급에 맞춘다. 작은 후속 수정으로 리뷰 등급이 내려가지 않게 하려는 것이다.

리뷰 행의 후보를 먼저 보고, 이어서 등급 표의 리뷰 후보를 낮은 등급부터 본다. 그 가운데 제공자와 등급이 맞는 첫 후보를 쓴다. 구현이 Grok 이면 Grok 이 아닌 후보에서 고른다.

구현 이력을 알 수 없으면 경고하고 띄운다.

### 커밋 검사

Codex worker 도 한국어 문서를 쓰므로(스펙 DECISION15), 어느 에이전트든 거치는 git 커밋에서 검사한다.

- 훅은 워크트리의 git 폴더에 두고 그 워크트리에만 건다. 작업 트리에 파일이 생기지 않고 워크트리와 함께 지워진다.
- 검사기는 띄울 때 복사한다. 플러그인의 설치 경로는 갱신할 때마다 바뀐다.
- 저장소의 원래 훅을 이어 부르고 그 종료 코드로 끝난다.
- 같은 훅에 비공개 낱말 검사도 있다. 이 기능과 별개이고 `.md` 밖의 파일과 커밋 메시지도 본다.

구성과 건너뛰는 조건은 `commit-check.ts` 와 `dispatch.mjs` 의 머리 주석이 원본이다.

## 실패와 일관성

- 목록을 읽지 못하면 세대를 바꾸지 않고 경고한다. 직접 고른 옛 세대는 감지 기록이 새 세대를 알 때만 거절한다.
- 감지에 실패해도 다음 날 다시 읽는다. 실패한 보드 쓰기만 같은 항목 ID 로 다시 한다.
- 이력 쓰기가 실패해도 띄우기를 막지 않는다.
- 머지, 리베이스, cherry-pick, revert 중에는 한국어 검사를 하지 않는다. 다른 브랜치에서 온 줄이기 때문이다.
- `git commit --no-verify` 는 막지 못한다. 실수를 막는 장치이고 보안 경계가 아니다.

### 낡은 모델 목록의 관찰

Codex CLI 는 서버 목록을 받지 못하면 실행 파일에 든 기본 목록을 낸다. 그 CLI 버전에 들어 있는 것이라 낡을 수 있다.

2026-11-22 에 감지 기록이 codex-cli 0.166.0 의 기본 목록으로 덮였다. 그 목록에는 `gpt-6.1-sol` 이 "Latest" 로 있고 `gpt-6.2-*` 가 없었다.

그래서 이미 본 세대보다 낮아진 목록은 저장하지 않고 `MODEL-LIST-OLDER` 를 알린다.

## 검증 전략

- **선택, 세대, 재시도, 리뷰 등급**: 가짜 Orca 와 Codex 로 확인한다.
- **새 모델 감지**: 시각과 명령을 주입해 확인한다.
- **커밋 검사**: git 을 띄우지 않고 메모리 가짜와 가짜 명령 실행으로 판단만 본다(사용자 결정 2026-12-14).

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 선택 검사의 자리 | 지시서 검사와 띄우기 양쪽 | 작성자 | 한쪽만 두면 `--lint-ack` 이나 검사기 오류로 넘어갈 수 있다 |
| DECISION2 | 결제와 잠금 낱말 | 넓게 찾는다 | 작성자 | 막지 않는 경고라 놓치는 것보다 조금 더 걸리는 편이 낫다 |
| DECISION3 | 한국어 검사를 거는 자리 | git `pre-commit` 훅. Codex hook 은 쓰지 않는다 | 작성자 | Codex hook 은 명령의 글자만 봐 스크립트 안의 커밋을 놓친다. 원본은 [ADR-036](../../../adr/036-worker-commit-korean-check.md)이다 |

DECISION3 을 정할 때는 이유가 하나 더 있었다. Codex 는 hook 이 바뀔 때마다 사람에게 신뢰를 다시 물어 worker 가 멈췄다. 지금은 설치된 플러그인의 hook 을 자동으로 신뢰해 이 문제는 풀렸다.
