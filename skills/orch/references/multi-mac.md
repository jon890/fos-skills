# 두 맥 경계

두 맥의 코디네이터가 같은 저장소에서 일할 때 맥 사이로 나가는 orca 호출을 제한한다.
제품 결정은 [스펙](../../../docs/features/multi-mac/spec.md), 구조는 [설계](../../../docs/features/multi-mac/design.md)가 소유한다.
판정 규칙의 원본은 `scripts/lib/multi-mac-policy.ts` 머리 주석이다.

## 막는 것과 여는 것

- 교차 맥 호출은 `local` 이 아닌 `--on`, `--environment`, `--host environment:`, `--pairing-code`, `ORCA_ENVIRONMENT` 가 든 orca 호출이다.
- 여는 것은 허용 저장소의 세션에서 등록한 상대 코디네이터로 보내는 `orca orchestration send --on <상대> --to <코디네이터>` 하나다.
  - 옵션은 `--on`, `--to`, `--from`, `--subject`, `--body`, `--type`, `--priority`, `--json` 만 쓴다. 파일을 붙이는 옵션은 막는다.
  - 값에 변수나 명령 치환을 쓰지 않는다. 제목과 본문에 비공개 낱말이 있으면 막는다.
- 상대 맥의 터미널, 화면, 검색, 파일을 읽거나 실행하는 호출과 `ssh` 같은 원격 셸로 상대의 이름이나 주소에 닿는 명령은 막는다.
  - ssh 의 실제 접속 호스트는 `-o HostName`, `-J` 같은 옵션과 ssh 설정을 `ssh -G` 로 읽어 확인한다. 목적지가 변수면 막는다.
- 머신 정책이 없거나 틀리면 교차 맥 호출은 모두 막는다. 로컬 orca 호출은 그대로 쓴다.
- 교차 맥 `reply --on` 은 막는다. 인계 회신도 `send --on` 으로 보내고 제목과 본문의 인계 번호로 원래 요청과 맞춘다.
- 판별한 에이전트가 Claude Code 가 아니면 교차 맥 호출을 막는다. Codex 는 훅 적용을 확인하기 전까지 참여하지 않는다([ADR-007](../../../docs/adr/007-codex-manifest-without-hooks.md)).

훅은 실제로 실행되는 호출의 인자만 본다. heredoc 본문, 따옴표 안, 주석에 상대 이름이 있어도 막지 않는다.
제어문 안, 명령 치환 안, 변수로 된 orca 경로의 호출도 찾는다. 원격 지정 자리가 변수라 확인할 수 없으면 막는다.
머신 정책의 `role` 은 지금 판정에 쓰지 않는다. 두 맥 모두 저장소와 상대를 같은 기준으로 검사한다.

## 적용 경로

| 경로 | 막는 호출 |
| --- | --- |
| PreToolUse 훅 `hooks/block-cross-mac.ts` | Claude 의 Bash 명령에 직접 쓴 orca 와 원격 셸 호출 |
| orca 래퍼 `scripts/lib/multi-mac/orca` | 하위 스크립트와 orch 내부가 PATH 로 부르는 orca. 세션 시작 훅 `hooks/multi-mac-env.ts` 가 모든 맥의 Bash PATH 맨 앞에 두고, 세션 작업 디렉터리를 `ORCH_SESSION_CWD` 로 적는다. 래퍼는 세션 디렉터리와 지금 디렉터리의 저장소를 모두 판정한다 |

사용자 셸, 진짜 orca 를 절대경로로 부르는 하위 프로세스, 다른 에이전트는 이 경로 밖이라 운영 규칙으로 지킨다.

## 설정

두 파일의 칸은 [설정 스키마](../../../docs/data-schema.md#사용자-설정-파일)가 소유한다.

1. 사용자가 각 맥에 머신 정책 `~/.config/orch/peer-boundary.json` 을 둔다. 상대 맥의 안정 id, 지금과 예전 환경 이름, 주소 별칭, 허용 저장소와 그 저장소의 상대 코디네이터를 적는다.
   - 맡음과 인계를 쓰려면 `self` 에 이 맥의 id(상대 맥이 `peers[].id` 로 적은 값)와 사람이 읽는 이름을 적는다.
   - 페어링을 다시 하면 환경 이름과 id 가 바뀐다. 바뀐 값을 정책에 더하고 저장소 설정을 고친다.
2. 코디네이터가 협업할 저장소의 `<orch 루트>/peer-boundary.json` 에 상대 하나를 머신 정책의 값에서 골라 적는다.
3. 새 Claude 세션을 열고 그 저장소에서 점검한다. 모든 줄이 `OK` 여야 한다.

```bash
node "$(dirname "$(command -v orca)")/multi-mac-check.ts"
```

모듈을 찾지 못한다는 오류나 `FAIL PATH 의 orca` 는 래퍼가 PATH 에 없다는 뜻이다. 새 세션에서 다시 점검한다.
두 파일의 옛 이름은 `multi-mac.json` 이다. 새 이름이 없을 때만 옛 이름을 읽는다.
`FAIL 머신 정책 이름` 이나 `FAIL 저장소 설정 이름` 은 옛 이름을 읽었거나 두 이름이 함께 있다는 뜻이다. 안내대로 새 이름으로 옮기거나 옛 파일을 지우고 다시 점검한다.
`FAIL 정책 경로` 는 테스트용 `ORCH_MULTI_MAC_POLICY` 가 세션 환경에 남아 있다는 뜻이다. 그 변수를 비운다.
회사 맥(`role: company`)은 비공개 낱말 목록이 비어 있으면 `FAIL 비공개 낱말` 이다.

## 양쪽 맥 확인

정식 훅을 머지하고 양쪽 맥의 플러그인을 갱신한 뒤 코디네이터가 각 맥에서 한다. 이 확인을 마치기 전에는 임시 훅을 지우지 않는다.

1. 점검 명령이 모두 `OK` 다.
2. 등록한 상대 코디네이터로 테스트 메시지를 send 하면 통과한다.
3. 상대 환경으로 `orca terminal list --environment <상대>` 를 부르면 훅이 거부한다.
4. 훅이 보지 못하는 하위 프로세스로 부른다. `node -e "process.exit(require('child_process').spawnSync('orca',['terminal','list','--on','<상대>'],{stdio:'inherit'}).status)"; echo $?` 가 126 이다.
5. 허용 목록 밖 저장소에서 2 를 부르면 거부한다.

## 맡음과 인계

GitHub 이슈를 연결한 보드 항목(`issue` 칸)만 대상이다. 규칙의 원본은 [이슈 추적의 맡음 규칙](../../../docs/features/issue-tracking/spec.md#맡음-규칙), 판정은 `scripts/lib/claims.ts` 머리 주석이다.

| 명령 | 하는 일 |
| --- | --- |
| `orch board claim <항목>` | 맡은 쪽이 없으면 맡음 댓글과 담당자를 단다. 다른 쪽이 맡았거나 거의 동시에 져서 양보했으면 `CLAIM-REFUSED` 로 지금 맡은 쪽을 알린다 |
| `orch board claim <항목> --check` | 댓글 없이 판정만 해 보드 표시를 맞춘다. 보드 값과 다르면 `CLAIM-DIFF` 를 낸다 |
| `orch board unclaim <항목>` | 놓음 댓글을 달고 담당자에서 뺀다 |
| `orch board handoff <항목> --on <환경> --summary <글>` | push 한 브랜치를 등록한 상대 맥에 넘긴다. 넘김 댓글을 달고 인계 요청을 보낸다. 실패하면 같은 명령으로 같은 인계를 다시 보낸다 |
| `orch board handoff --sync` | 받은편지함의 인계 요청과 회신을 처리한다. 받는 맥은 항목을 올리고 맡은 뒤 회신하고, 보내는 맥은 받는 맥의 맡음을 확인한 뒤 원본을 내린다 |

- 보드 항목에 이슈를 연결하는 길은 `orch board issue <항목> [--attach <번호 또는 주소>]` 와 띄우기, 상주 루프다([보드의 기능 이슈](board.md#이슈와-맡은-쪽)). 이슈를 만들거나 붙인 코디네이터가 바로 맡는다.
- 이슈 기능도 머신 정책의 `owner`(비공개 저장소의 소유자 확인)와 `self`(맡음 댓글의 맥)가 필요하다. 없으면 GitHub 를 부르지 않고 `ISSUE-SKIP` 으로 알린다.
- worker 띄우기는 이슈를 연결한 항목을 이 맥이 맡았고 끝나지 않은 인계가 없을 때만 시작한다. 막히면 `CLAIM-REFUSED` 의 안내를 따른다.
- 요약은 지금까지 한 일과 다음 일을 한 문단 500자 이하로 적는다. 코드, 파일 경로, 비공개 낱말을 넣으면 보내지 않는다.
- 인계 중 양쪽은 새 작업을 보류한다. 자동 해제와 취소 명령은 없다. 상대가 답하지 않으면 같은 인계를 다시 보내고, 급하면 사용자가 양쪽 보드와 이슈를 보고 정리한다.
- 회신을 기다리는 동안 코디네이터는 메일이 올 때 `orch board handoff --sync` 를 부른다. 이 명령은 받은편지함을 읽기만 한다.
