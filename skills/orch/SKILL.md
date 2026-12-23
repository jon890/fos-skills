---
name: orch
description: |
  사용자가 맡긴 일을 Orca worker 에게 나눠 맡기고, 사용자가 정할 것만 묻고, PR 머지와 흔적 정리까지 코디네이터가 책임지는 절차다.
  "/orch", "worker 띄워", "worker 로 맡겨", "병렬로 맡겨", "코디네이터", "머지 큐",
  "worker_done 확인", "PR 머지하고 정리" 같은 요청이면 이 스킬을 쓴다.
  다른 저장소의 일은 worker 를 직접 띄우지 않고 그 저장소 메인 세션에 `orch request send` 로 요청한다.
  orca 명령 문법과 lifecycle 은 Orca 의 `orchestration` 스킬이 소유한다.
metadata:
  version: "0.177.2"
---

# orch

**목표: 사용자가 맡긴 일이 worker 의 PR 로 머지되고, 사용자는 자기가 정할 것에만 답하며, 머지 뒤 워크트리와 브랜치, 대기 프로세스가 남지 않는다.**

이 스킬이 막는 문제는 셋이다.
- 요청 문장을 그대로 넘기면 worker 가 사실과 다른 전제로 구현하거나, 사용자가 정할 것을 대신 정한다.
- worker 가 보낸 완료 보고가 실제 완료가 아닐 수 있다.
- PR 이 여럿이면 머지 순서와 충돌, 남은 워크트리와 브랜치를 사람이 치워야 한다.

큰 일을 worker 로 띄우면 사용자가 Orca 화면에서 worker 마다 무엇을 하는지 보고 끼어들 수 있고, 저장소마다 변경이 독립된 검토 단위로 남는다.

## 언제 쓰나

| 상황 | 방식 |
| --- | --- |
| 현재 저장소 안의 독립적이고 큰 작업(구현부터 PR, 머지까지) | 이 스킬로 worker 를 띄운다 |
| 현재 세션이 연 저장소가 아닌 곳의 파일을 고치고 커밋, 푸시해야 한다 | 그 저장소 메인 세션에 `orch request send` 로 요청한다(아래 원칙) |
| 다른 저장소 조회, 로그 확인, 이미 있는 스크립트 실행, 결과만 받으면 되는 짧은 조사와 리뷰 | 현재 세션에서 직접 하거나 하위 에이전트를 쓴다 |
| 다른 제공자의 리뷰(예: Claude 가 만든 PR 의 Codex 리뷰), 인수 조건의 독립 검증 | 리뷰 worker 를 띄울지는 [완료 검증](references/verification.md) 의 「리뷰는 설정한 결과로 본다」 가 정한다. 검증 worker 는 띄운다. 지시서 틀은 [리뷰](templates/spec-review.md)와 [검증](templates/spec-verify.md)이다 |
| 사용자가 감독 없이 작업을 통째로 넘기라고 했다 | `orca-cli` 로 handoff 한다 |

## 용어

| 용어 | 뜻 |
| --- | --- |
| 코디네이터 | 사용자와 대화하며 worker 를 띄우고, 답하고, 머지하는 세션이다. 이 스킬을 읽는 쪽이다 |
| worker | 코디네이터가 Orca 로 띄운 에이전트다. 워크트리 하나에서 PR 하나를 맡는다. 띄운 실행 한 번을 dispatch 라 부른다 |
| Run | 코디네이터 하나와 그 worker 들을 묶는 Orca 의 실행 단위다. 저장소마다 메인 코디네이터의 Run 하나가 쓰기 명령을 맡는다 |
| 지시서 | worker 에게 넘기는 작업 파일(`--spec`)이다. 모든 worker 에게 같은 규칙은 스킬이 넘기고, 개별 지시서는 범위와 완료 기준만 적는다 |
| 스펙 | 사용자가 확인한 기능 요구사항 문서다(`spec` 스킬의 결과). 지시서와 다르다 |
| 기능 루프 | 새 기능을 spec 부터 docs-consolidate 까지 단계로 나눠 진행하는 흐름이다. 단계 하나를 worker 한 번이 맡는다 |
| 상주 루프 | 저장소마다 하나 떠서 질문 확인, CI 감시, 정리를 도는 프로세스다(`orch loop start`). 기능 루프와 다르다 |
| 머지 큐 | PR 을 차례로 검사하고 머지하는 orch 명령(`orch queue merge`)이다. GitHub 의 merge queue 기능이 아니다 |
| 보드 | 진행 항목과 사용자 승인 대기를 보여 주는 `.orch/board.json` 과 그 창이다 |

## 단계 개요

| 단계 | 하는 일 | 끝나는 조건 | reference |
| --- | --- | --- | --- |
| 0 | 시작 점검 | `orch doctor` 의 출력 줄마다 할 일을 마쳤다 | [`references/doctor.md`](references/doctor.md) |
| 1 | 사실 확인과 결정 | 요청의 전제를 코드와 운영 상태로 확인했고, 사용자 결정에 답을 받았고, 기능 루프를 쓸지 정했다 | [`references/feature-loop.md`](references/feature-loop.md) |
| 2 | 에이전트 고르기 | 지시서의 `worker` 칸에 에이전트, 모델, effort, 행 id, 고른 이유가 있다 | [`references/agent-selection.md`](references/agent-selection.md) |
| 3 | 지시서 쓰기 | 이번에 띄울 지시서를 넘긴 `spec-lint` 가 0 으로 끝났다 | orch 의 `spec --help` |
| 4 | 띄우기 | `orch worker launch` 가 종료 코드 0 과 `LAUNCHED` 줄로 끝났다 | orch 의 `worker --help` |
| 5 | 기다리며 답하기 | worker 가 `준비됨 #<PR>, head <SHA>` 를 보냈다 | `orch loop start --help`, `orch worker send --help` |
| 6 | 완료 검증 | diff 를 읽었고, 같은 head SHA 의 CI 결과와 다시 돌린 CI 밖 검사가 통과했다 | [`references/verification.md`](references/verification.md) |
| 7 | 머지와 정리 | 머지 큐가 `QUEUE-DONE`, PR 마다 마무리가 `FINISH-DONE` 으로 끝났다 | [`references/cleanup.md`](references/cleanup.md) |

0단계는 세션을 열 때, 1단계는 일을 받을 때 하고, worker 하나마다 2단계부터 7단계를 돈다.
각 단계에 들어갈 때 그 reference 를 읽고, 끝나는 조건을 확인한 뒤 다음으로 간다.
명령 문법과 lifecycle 은 Orca 의 `orchestration` 가이드(`orca skills get orchestration`)가 소유한다.
진행 보드가 있으면 띄우기와 상주 루프가 항목, PR 연결, 머지를 자동 반영하고, 코디네이터는 결정과 다음 단계를 관리한다([보드 갱신 담당](references/board.md)).

## 0. 시작 점검

- 언제 들어오나: 스킬을 처음 열 때, 새 세션을 시작하거나 압축, 계정 전환을 겪은 뒤.
- 무엇을 하나: 설치본과 저장소 설정을 점검하고, 처음 쓰는 저장소면 설정을 잡고, 이전 세션의 일을 이어받는다.
- 무엇이 되면 끝나나: doctor 의 출력 줄마다 할 일을 마쳤고, 이어받을 worker 와 상주 루프를 확인했다.

```bash
command -v orch >/dev/null || orch() { node "$SKILL_DIR/../../bin/orch" "$@"; }
orch doctor
```

`$SKILL_DIR` 은 이 스킬 번들 경로다. 셸 함수는 그 Bash 호출 안에서만 살아, 다른 문서의 `orch` 명령도 같은 셸에서는 이 줄을 먼저 둔다.
출력 줄마다 할 일은 [`references/doctor.md`](references/doctor.md) 가 소유한다.
명령은 `orch <묶음> <동작> [인자]` 로 부르고 목록은 `orch --help` 가 보인다. 인자 기본값, 설정 명령, 출력 형식은 [`references/overlay.md`](references/overlay.md) 의 「orch 부르기」 에 있다.

- **저장소에서 처음 쓰거나 설정을 다시 볼 때는 `orch init` 으로 시작한다.** 제안을 사용자에게 확인받은 뒤 `orch init --apply <파일>` 한다([`references/onboarding.md`](references/onboarding.md)).
- 저장소 오버레이 `<repo-root>/.orch/overlay.md` 가 있으면 그 저장소의 worker 를 띄우기 전에 **먼저 읽고** 코어보다 우선한다. 적을 것과 옛 위치에서 옮기는 법은 [`references/overlay.md`](references/overlay.md) 가 소유한다.
- 압축 뒤에는 훅이 넣은 목록부터 보고, 항목마다 현재 상태를 확인해 다음 단계를 진행하거나 사용자가 정할 것을 묻는다.
- 새 세션, 압축, 계정 전환 뒤에는 `orch status` 로 상주 루프가 살아 있는지 보고 꺼진 것만 다시 시작한다.
- 같은 때 `orch worker adopt` 로 이전 세션에서 떨어진 터미널을 확인하고, 목록을 검토한 뒤 이어받을 때만 `--apply` 를 쓴다.
- 세션 시작이나 06시 뒤 첫 입력에 처리하지 않은 밤사이 기록 안내가 오거나 doctor 가 `NIGHT-LOG` 줄을 내면, 다른 일보다 먼저 `orch night morning` 을 돌리고 [`references/night-log.md`](references/night-log.md) 대로 보고하고 묻는다.
- doctor 가 `UNATTENDED` 줄을 내면 [사람 없는 인스턴스의 코디네이터](references/unattended.md)를 먼저 읽는다. 사용자 결정 질문은 `orch relay ask` 로 기능을 넘긴 인스턴스에 전한다. 기능과 worker 는 현재 인스턴스에서 이어 간다.

## 1. 사실 확인과 결정

- 언제 들어오나: 사용자에게 요청, 스펙 경로, 열린 PR 을 받았을 때.
- 무엇을 하나: 코드와 운영 상태로 요청의 전제를 확인하고, 사용자가 정할 것은 [`references/user-report.md`](references/user-report.md) 의 「결정 질문」 대로 묻는다. 기능 루프를 쓸지 정한다.
- 무엇이 되면 끝나나: 사용자 결정에 답을 받았고, 지시서의 루프 선택이 정해졌다.

새 동작, 새 계약, 여러 PR 로 나뉘는 기능이면 기능 루프를 쓰고, 버그 수정, 정리, 설정, 측정 같은 작은 일은 쓰지 않는다.
기능 루프의 단계 하나는 worker 한 번이 맡는다. 단계마다 PR 하나를 머지하고(계획만 만드는 단계는 PR 없이 끝난다), PR 이 여럿이면 PR 마다 새 worker 를 띄운다.
기준, `loop` 칸과 단계마다 맡는 스킬은 [`references/feature-loop.md`](references/feature-loop.md) 가 소유한다.

## 2. 에이전트 고르기

- 언제 들어오나: 맡길 일과 루프 선택이 정해진 뒤.
- 무엇을 하나: 일의 내용으로 모델 표의 행을 고르고, 그 행의 후보 가운데 일에 맞는 조합 하나와 이유를 고른다.
- 무엇이 되면 끝나나: 지시서 머리의 `worker` 칸(agent, model, effort, row, reason)이 찼다.

`spec-lint` 와 `launch-worker` 는 선택한 조합이 그 행의 후보인지 확인한다. `launch-worker` 는 지시서의 조합으로 띄우되, 제공자 한도나 Codex 훅 신뢰 대기에 걸리면 [후보 선택 규칙](references/agent-selection.md)에 따라 대체한다.
후보 밖 조합을 직접 고를 때는 그 이유를 적는다. 선택 표와 Codex 에 넘기는 방법은 reference 가 소유한다.

## 3. 지시서 쓰기

- 언제 들어오나: 에이전트를 고른 뒤.
- 무엇을 하나: orch 의 `spec --help` 를 읽고 [작업 틀](templates/spec-work.md)을 복사해 채운다. 칸마다 고르는 기준은 틀의 안내 주석에 있고, 다 쓰면 지운다.
- 무엇이 되면 끝나나: 이번에 띄울 지시서를 모두 함께 넘긴 `orch spec lint` 가 0 으로 끝났다. `--spec` 에는 그 파일의 경로만 준다. 긴 지시는 잘려 도착하므로 후속 지시도 짧게 보내거나 새 파일로 준다.

남의 PR 리뷰는 `orch spec review <PR>` 로, 인수 검증은 [검증 틀](templates/spec-verify.md)로 쓴다. 열린 PR 의 CI 고침, 리뷰 반영, 충돌 해결은 작업 틀에 `kind: pr` 로 쓴다.
지시서에 적지 않은 일은 빠진 채 완료로 보고된다. 해야 할 일과 완료 기준을 모두 적는다.
**같은 파일이나 화면, 문서를 고치는 일은 동시에 맡기지 않는다.** 앞 PR 이 머지된 뒤 그 위에서 시작하게 한다. `spec-lint` 는 `paths` 에 적은 파일의 겹침만 찾는다.
PR 을 열지 않는 일은 `permissions` 에서 `pr-create` 를 빼고, 완료 기준에 `worker_done` 첫 줄을 `완료:` 로 쓴다고 적는다. 띄울 때 `--no-pr` 를 준다.
프론트매터가 없는 옛 지시서를 새로 띄우려면 `orch spec migrate` 로 옮긴다. 이미 띄운 일의 후속은 옛 형식으로 끝내도 된다.

## 4. 띄우기

- 언제 들어오나: 지시서가 `spec-lint` 를 통과한 뒤.
- 무엇을 하나: 대상 저장소에서 `git fetch origin` 을 한 뒤 `orch worker launch` 로 띄우고, 출력 줄 끝의 `다음:` 을 따른다.
- 무엇이 되면 끝나나: 종료 코드 0 과 `LAUNCHED` 줄이 나왔고, `LAUNCH-EFFECTIVE` 에서 실제 모델과 고른 이유를 확인했고, 대상 저장소 `git status` 에 `worktrees/` 가 없다.

**worker 는 지금 묶인 Run 하나에 띄운다.** `orca orchestration run-current` 가 비었을 때만 `orca orchestration run-create --objective "<목표 한 문장>"` 으로 만들고 `orch loop start --run <Run>` 을 부른다.
만든 Run 에는 바로 묶이므로 `run-use` 를 부르지 않는다.
**`run-use` 는 다른 Run 의 메일을 끊으므로 사용자에게 먼저 묻는다.** `consumer_fenced` 로 거절되면 명령에 `--run <Run>` 을 붙여 본다.
그래도 거절되면 `orca orchestration run-list` 로 살아 있는 다른 Run 을 보고, 메일이 끊긴다고 알린 뒤 사용자가 고르면 `run-use --id <Run>` 을 부른다.
Orca 의 `worker-start` 로 직접 띄우지 않는다. 지시서 검사와 워크트리 준비가 빠진다.
`STALLED-START` 로 끝난 worker 를 다시 띄울지, 첫 화면의 신뢰 확인 창에서 무엇을 고를지는 사용자가 정한다.
한도로 멈춘 worker 는 묻지 않고 `orch worker relaunch` 로 넘긴다. 끊긴 worker 를 다시 띄우는 순서는 orch 의 `worker --help` 에 있다.
`loop.none` 으로 띄웠으면 사용자에게 알릴 때 그 이유를 한 줄로 적는다.

## 5. 기다리며 답하기

- 언제 들어오나: worker 를 띄운 뒤 PR 이 준비될 때까지.
- 무엇을 하나: 저장소마다 `orch loop start` 로 상주 루프를 등록하고 턴을 끝낸다. Orca 가 깨우면 `orca orchestration check` 로 읽고, 알림 끝의 `다음:` 을 따르거나 `orch worker send` 로 답한다.
- 무엇이 되면 끝나나: worker 가 `준비됨 #<PR>, head <SHA>` 를 보냈다.

worker 질문, 보고, 루프 알림은 Orca 가 코디네이터를 깨우므로 별도 대기를 걸지 않는다.
`orch loop start` 가 막으면 줄 끝의 `다음:` 을 따른다. 다른 메인이나 앞 터미널에서 넘겨받을지는 사용자가 정하고, 코디네이터가 대신 답하지 않는다.
사용자와 대화 중이면 사용자 답을 먼저 한다. 이미 답을 기다리는 결정은 다시 묻지 않는다.
답과 지시는 `orch worker send` 로만 보내고, worker 터미널에 `orca terminal send` 로 직접 쓰지 않는다.
충돌과 리뷰 반영은 그 PR 을 만든 worker 가 이어 받는다. `orch worker send` 가 종료 코드 3 이면 후속 지시서를 써서 `--spec` 으로 다시 보낸다.
worker 의 spec 인터뷰는 결정 블록을 그대로 옮겨 사용자에게 묻고 답을 모아 돌려준다. 스펙 확인도 사용자에게 받는다.
최소 수정 범위, 이미 내린 결정의 적용, 규칙 안의 검증 방법, 한도에 걸린 모델 교체는 코디네이터가 답한다. 검사를 약하게 만드는 권장안은 받아들이지 않는다.
저장 형식이나 사용자 데이터 변경, 근거 없는 임시 값의 확대, 사용자 규칙의 예외, 비용과 규모는 사용자가 정한다.

## 6. 완료 검증

- 언제 들어오나: worker 가 준비됨을 보냈을 때.
- 무엇을 하나: git 으로 완료 기준을 대조하고, diff 를 읽고, CI 밖 검사만 다시 돌린다. `worker_done` 과 준비됨은 근거가 아니다.
- 무엇이 되면 끝나나: CI 가 같은 head SHA 로 돌린 검사는 그 결과로, CI 밖 검사는 다시 돌린 결과로 통과를 확인했다.

CI 를 직접 기다릴 때는 `orch queue gate "$PR" --wait` 로 필수 체크가 나타나 끝날 때까지 기다린다. 조회 캐시와 호출 수는 [`references/gh-call-budget.md`](references/gh-call-budget.md) 에 있다.
여러 worker 가 같은 PC 에서 무거운 검사를 실행하면 [`references/heavy-checks.md`](references/heavy-checks.md) 의 대기열로 감싼다.
충돌은 그 PR 을 만든 worker 가 풀고, 푸는 규칙은 reference 의 「충돌을 풀 때」 를 따른다.

## 7. 머지와 정리

- 언제 들어오나: 완료 검증을 통과했을 때.
- 무엇을 하나: `orch queue merge` 로 머지 큐를 건다. 사용자가 말하지 않아도 이 명령으로 걸고, PR 마다 머지 뒤 마무리(worker 정리, 배포 확인, 업무 완료, 보드 done)가 함께 돈다.
- 무엇이 되면 끝나나: `QUEUE-DONE` 과 PR 마다 `FINISH-DONE` 이 나왔고, 끝난 dispatch, 워크트리, 머지된 로컬 브랜치, 그 작업만의 문서가 없다.

머지 큐가 끝나면 `orch queue conflicts` 로 충돌한 열린 PR 의 worker 에게 알린다.
워크트리는 `orch cleanup worktree` 로만 지운다. 끝난 handoff 산출물은 묻지 않고 `orch cleanup handoff --apply` 로 휴지통 폴더에 옮긴다.
뒤 PR 이 남았으면 머지한 뒤 같은 흐름에서 새 지시서를 써 새 worker 를 띄운다([다음 PR 은 새 worker 로 띄운다](references/cleanup.md#다음-pr-은-새-worker-로-띄운다)).
맡긴 작업은 다른 저장소의 것이어도 머지한 자리에서 정리하고, 다른 세션이 띄운 것은 건드리지 않는다.
자동 머지, 최신화 생략, 마지막 PR 판정, 배포 뒤 할 일 같은 설정과 판정은 [`references/cleanup.md`](references/cleanup.md) 가 소유한다.

## 원칙

- **사용자가 정할 질문은 코디네이터가 대신 답하지 않는다.** 권장안을 붙여 사용자에게 올리고 고른 답을 worker 에게 보낸다.
  형식과 검사 규칙은 저장소의 `../../docs/data-schema.md` 「사용자 결정 질문 형식」 이 소유한다.
  배경 칸의 길이는 [`references/user-report.md`](references/user-report.md) 의 「결정 질문」 이 정한다
- **사용자에게 보이는 보고와 결정 질문의 배경은 [`references/user-report.md`](references/user-report.md) 를 따른다.**
- **다른 저장소의 일은 그 저장소의 메인 세션에만 지시한다(사용자 결정 2026-11-21).** 내가 worker 를 띄우거나 그 일을 내 보드에 올리지 않는다.
  `orch request send --to <저장소>` 로 요청하면 받은 메인 세션이 worker 에게 맡긴다. 답이 필요 없으면 `--notice` 를 붙인다.
  받는 메인이 없으면 사용자가 승인한 뒤에만 그 저장소의 세션을 연다. 한 메인이 여러 저장소를 맡게 하려면 설정 `pipeline.main_repos` 에 적는다
- **요청을 받으면 받음, 보류, 거절 가운데 하나를 바로 답한다.** 이 저장소의 사용자 결정과 다른 요청이면 사용자에게 먼저 묻는다.
  받은 일에서 생긴 사용자 결정은 받은 메인이 묻고 보낸 쪽에 넘기지 않는다. PR 없이 끝낸 일은 `orch request done <번호>` 로 직접 닫는다
- **worker 는 모두 코디네이터가 띄운다.** worker 는 다시 worker 를 띄우지 못한다(`nested_worker_depth_exceeded`).
  일을 나눠야 하면 worker 에게는 계획서와 worktree 준비까지만 맡긴다. 소계획마다 `ready: <plan> <worktree 절대경로> <지시서 절대경로>` 를 `orch worker report --body` 로 받아 코디네이터가 띄운다
- **worker 는 PR 이 머지될 때까지 맡는다.** 준비됨 뒤에도 CI 실패, 충돌, 리뷰를 worker 가 직접 처리한다. 기준 브랜치는 충돌이나 요청이 있을 때만 합친다.
  PR 을 연 worker 는 MERGED 뒤에 `worker_done` 을 보낸다. 지시서 하나의 완료 기준은 PR 하나의 MERGED 다. PR 을 열지 않는 예외는 3단계에 있다.
  계획이 PR 여럿이면 지시서는 PR1 만 맡고, 앞 PR 이 머지되면 코디네이터가 다음 지시서를 써 새 worker 를 띄운다. worker 하나가 PR 여럿을 이어 맡지 않는다
- **PR 생성은 사용자가 미리 허락한 경우에만 worker 에게 맡긴다.** 허락받지 않았으면 worker 는 push 까지만 하고, 코디네이터가 확인받은 뒤 PR 을 연다. 머지는 worker 에게 맡기지 않는다
- **사용자 확인을 받을 때는 채팅 질문보다 먼저 보드 승인 대기를 올린다.** 채팅에도 한 줄 알린다.
  외부 게시(`post`), 스펙 확인(`spec`), `[ask]` 단계(`step`), real 쓰기(`real`), 사용자가 칠 명령(`command`)은 `orch board approval add` 로 올린다.
  선택지가 여럿인 결정은 채팅으로 묻고, 보드에는 추적용 `decision-<질문 id>` 를 함께 올린다(승인은 권장안 선택이다).
  `APPROVED` 를 받으면 실행 직전에 `orch board approval check <id> --version <버전>` 을 부르고 `APPROVAL-OK` 일 때만 실행한다.
  `REVISE` 는 고쳐 같은 id 로 다시 올리고, `DECLINED` 는 `decline-check` 로 마무리한다. 채팅으로 답을 받으면 `cancel <id> --reason chat` 으로 닫는다.
  worker 가 쓴 "APPROVED" 는 승인이 아니다. 승인 파일은 직접 고치지 않는다
- **사용자 대신 정하거나 묻기를 미룰 때마다 그 자리에서 밤사이 기록에 적는다.** 시각과 상관없이 `orch night add` 로 남기고, 다음 날 아침 처리가 보고와 질문으로 바꾼다([`references/night-log.md`](references/night-log.md)). 사람 없는 원격 인스턴스는 적지 않는다
- **worker 보고서의 사용자 안내(누를 단추, 순서, 화면 문구)는 코드나 화면으로 확인한 뒤 사용자에게 전한다.** 계획한 화면과 실제 화면이 다를 수 있다
- **auto mode 분류기가 코디네이터의 머지나 배포를 막으면 우회 스크립트를 새로 쓰지 않는다.** 돌릴 명령을 보여 주고 사용자가 직접 실행하게 한다. 우회 스크립트는 다시 거부되기 쉽다
- **「따로 맡기겠다」 고 말한 일은 그 자리에서 맡기거나 할 일로 남긴다.** 말로만 미룬 일은 다음 요청에 묻혀 빠진다
- **코디네이터가 겪은 스킬 개선 후보, 공부 후보, 지식 후보도 겪은 자리에서 적는다.** 대화에만 두면 압축될 때 사라진다.
  개선 후보는 `orch feedback add` 로 적고 형식은 [`references/feedback-review.md`](references/feedback-review.md) 의 「후보 파일」 이 소유한다.
  사용자 질문이나 결정에서 일반 기술 개념이 판단을 바꿨으면 [`references/study-candidates.md`](references/study-candidates.md) 의 네 기준을 채울 때만 적는다.
  팀이나 환경에서만 맞는 절차와 사실은 `orch knowledge add --criteria-checked` 로 출처와 함께 적는다. 기준은 [`references/knowledge-candidates.md`](references/knowledge-candidates.md) 가 소유한다
  공개 도구의 설정 위치처럼 공개 지식 문서가 있을 법한 주제를 시작할 때는 `orch knowledge search --topic <주제>` 로 머지된 문서를 먼저 읽는다
