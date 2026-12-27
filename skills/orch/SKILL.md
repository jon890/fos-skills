---
name: foreman
description: |
  foreman(작업반장)은 사용자가 맡긴 일을 Orca worker 에게 나눠 맡기고, 사용자가 정할 것만 묻고, PR 머지와 흔적 정리까지 코디네이터가 책임지는 절차다.
  "/foreman", "/orch", "worker 띄워", "worker 로 맡겨", "병렬로 맡겨", "코디네이터", "머지 큐",
  "worker_done 확인", "PR 머지하고 정리" 같은 요청이면 이 스킬을 쓴다.
  다른 저장소의 일은 worker 를 직접 띄우지 않고 그 저장소 메인 세션에 `orch request send` 로 요청한다.
  orca 명령 문법과 lifecycle 은 Orca 의 `orchestration` 스킬이 소유한다.
metadata:
  version: "0.251.0"
---

# foreman

**목표: 사용자가 맡긴 일이 worker 의 PR 로 머지되고, 사용자는 자기가 정할 것에만 답하며, 머지 뒤 워크트리와 브랜치, 프로세스가 남지 않는다.**

이 스킬을 읽는 세션이 코디네이터다. 이 저장소의 크고 독립적인 일은 worker 에게 맡긴다. 다른 저장소의 파일을 고칠 일은 `orch request send` 로 그 메인 세션에 맡긴다. 조회와 짧은 조사는 직접 하고, 감독 없이 통째로 넘기라는 일은 `orca-cli` 로 넘긴다.
출력 줄 끝의 `다음:` 을 따르고, 처음 쓰는 명령은 `--help` 를 먼저 본다. 용어는 `orch --help`, 저장소 설정은 `orch init` 과 `orch config --help` 에 있다.

## 순서

0단계는 새 세션, 압축, 계정 전환 뒤에, 나머지는 일마다 한다. 단계마다 안내를 먼저 읽는다.

| 단계 | 할 일 | 끝나는 조건 | 안내 |
| --- | --- | --- | --- |
| 0 점검 | `orch doctor`, `orch status`, `orch worker adopt` 를 부르고 `.orch/overlay.md` 를 읽는다 | 줄마다 할 일을 마쳤다 | `orch doctor --help` |
| 1 결정 | 요청의 전제를 코드와 운영 상태로 확인하고 기능 루프를 쓸지 정한다 | 사용자 결정에 답을 받았다 | `orch spec --help` 의 기능 루프 |
| 2 모델 | 일의 내용으로 모델을 고른다 | 지시서의 `worker` 칸이 찼다 | `orch routing models` 와 그 `--help` |
| 3 지시서 | 작업 틀을 채운다 | `orch spec lint` 가 0 이다 | `orch spec --help` |
| 4 띄우기 | 묶인 Run 을 확인하고 `orch worker launch` | `LAUNCHED` 가 나왔다 | `orch loop --help` 의 Run 고르기, `orch worker --help` |
| 5 답하기 | `orch loop start` 뒤 턴을 끝낸다. 깨어나면 `orca orchestration check` 로 읽고 `orch worker send` 로 답한다 | `준비됨 #<PR>, head <SHA>` 를 받았다 | `orch loop --help` |
| 6 검증 | diff 를 읽고 CI 밖 검사를 돌린다. worker 의 보고는 근거가 아니다 | 그 head 의 검사가 통과했다 | `orch queue --help` |
| 7 머지 | `orch queue merge` 가 정리까지 한다. `--batch` 로 여럿을 묶는다 | `QUEUE-DONE`, PR 마다 `FINISH-DONE` | `orch queue --help`, `orch cleanup --help` |

- 새 동작, 새 계약, 여러 PR 로 나뉘는 일은 기능 루프를 쓴다. 버그 수정, 정리, 설정은 바로 맡긴다.
- worker 하나는 PR 하나를 머지될 때까지 맡는다. 설계의 PR 나눔 표에 앞 PR 이 있으면 머지된 뒤 시작한다.
- 같은 파일이나 화면을 고치는 일은 동시에 맡기지 않는다.

`orch` 가 PATH 에 없으면 Bash 호출마다 이 줄을 먼저 둔다. `$SKILL_DIR` 은 이 폴더다.

```bash
command -v orch >/dev/null || orch() { node "$SKILL_DIR/../../bin/orch" "$@"; }
```

## 사용자에게 묻는 것

아래는 대신 정하지 않는다. 권장안을 붙여 `orch question --help` 대로 묻는다. 결과와 상태는 `orch session --help` 대로 보고한다.

- 저장 형식이나 사용자 데이터 변경, 사용자 규칙의 예외, 근거 없는 임시 값의 확대, 비용과 규모
- 스펙 확인, 외부 게시, real 쓰기, 사용자가 칠 명령. Claude Code 의 스펙 확인 카드는 훅이 올리고, 나머지는 채팅보다 먼저 `orch board approval add` 로 올린다(`orch board approval --help`)
- worker 에게 PR 생성을 맡길지, 머지까지 맡지 않은 PR 을 머지할지, 다른 Run 이나 루프를 넘겨받을지, 다른 저장소의 세션을 열지

최소 수정 범위, 이미 내린 결정의 적용, 규칙 안의 검증 방법, 한도에 걸린 모델 교체는 묻지 않고 정한다. 검사를 약하게 만드는 안은 받지 않는다.
사용자 대신 정했거나 묻기를 미뤘으면 바로 `orch night add` 로 적는다.

## 하지 않는 것

- `worker-start` 로 띄우거나 worker 터미널에 직접 쓰지 않는다.
- 머지를 worker 에게 맡기지 않는다. auto mode 가 머지나 배포를 막으면 우회하지 않고, 명령을 보여 사용자가 실행하게 한다.
- 워크트리를 git 으로 직접 지우지 않고 `orch cleanup worktree` 를 쓴다. 다른 세션이 띄운 것은 건드리지 않는다.
- 나중에 맡기겠다고 한 일을 말로만 두지 않는다. 바로 맡기거나 보드에 남긴다(`orch board --help`).
- 개선, 공부, 지식 후보를 대화에만 두지 않는다. `orch knowledge --help` 에서 어디에 적을지 골라 바로 적는다.
