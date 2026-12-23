# 인스턴스 분배

여러 인스턴스의 코디네이터가 같은 저장소에서 일할 때, 인스턴스 사이로 나가는 orca 호출과 작업 넘김을 안내한다.
인스턴스에는 사용자가 쓰는 맥과 사람 없는 원격 인스턴스가 들고, 수를 둘로 고정하지 않는다.
경계의 제품 결정은 [스펙](../../../docs/features/orch/multi-mac/spec.md), 구조는 [설계](../../../docs/features/orch/multi-mac/design.md)가 소유한다.
인계와 분배의 제품 결정은 [스펙](../../../docs/features/orch/instance-distribution/spec.md), 구조는 [설계](../../../docs/features/orch/instance-distribution/design.md)가 소유한다.
판정 규칙의 원본은 `scripts/lib/distribution/multi-mac-policy.ts` 머리 주석이다.

## 막는 것과 여는 것

- 인스턴스 사이로 나가는 호출 가운데 허용하는 것은 허용 저장소의 세션에서 등록한 상대 코디네이터로 보내는 `orca orchestration send --on <상대> --to <코디네이터>` 하나다. 인계 회신도 이것으로 보낸다. 값에 변수나 명령 치환을 쓰지 않는다.
- 상대의 터미널, 화면, 파일을 읽거나 `ssh` 로 상대에 접속하는 명령, `reply --on`, 다른 인스턴스에서 온 메일에 하는 reply 는 막는다. 거절 문구가 대신 보낼 명령을 보여 준다.
- 머신 정책이 없거나 틀리면 인스턴스 사이 호출을 모두 막는다. Claude Code 가 아닌 에이전트의 호출도 막는다.
- 다른 인스턴스에서 온 질문은 답해도 이쪽에 기록이 남지 않는다. 답한 뒤 `orch question close <질문 id> --reason <이유>` 로 닫는다.
- 훅 `hooks/block-cross-mac.ts` 와 orca 래퍼 `scripts/lib/multi-mac/orca` 가 막는다. 사용자 셸, orca 를 절대경로로 부르는 프로세스, 다른 에이전트는 이 경로 밖이라 운영 규칙으로 지킨다.

## 설정

두 파일의 칸은 [설정 스키마](../../../docs/data-schema.md#사용자-설정-파일)가 소유한다.

1. 사용자가 각 인스턴스에 머신 정책 `~/.config/orch/peer-boundary.json` 을 둔다. 상대 인스턴스의 안정 id, 지금과 예전 환경 이름, 주소 별칭, 허용 저장소와 그 저장소의 상대 코디네이터를 적는다.
   - 맡음과 인계를 쓰려면 `self` 에 이 인스턴스의 id(상대 인스턴스가 `peers[].id` 로 적은 값)와 사람이 읽는 이름을 적는다.
   - 페어링을 다시 하면 환경 이름과 id 가 바뀐다. 바뀐 값을 정책에 더하고 저장소 설정을 고친다.
2. 코디네이터가 협업할 저장소의 `<orch 루트>/peer-boundary.json` 의 `peers` 목록에 상대를 머신 정책의 값에서 골라 적는다. 상대가 여럿이면 여러 개를 적고, 인계는 `--on <환경>` 이 가리키는 상대 하나로 간다. 상대 하나를 `peer` 로 적은 옛 꼴도 그대로 읽는다.
   - `coordinator` 는 상대 코디네이터의 터미널 handle(`term_…`)로 적는다. `--sync` 가 받은 메시지의 보낸 쪽 터미널과 비교하므로 Run 주소(`run:…`)로 적으면 인계 메시지를 모두 건너뛴다.
   - 상대 코디네이터 세션이 사람 없이 다시 뜨는 원격 인스턴스는 머신 정책의 저장소 규칙에 `coordinators` 대신 `"match": "environment"` 를 두고, 그 상대의 `devices` 에 장치 이름을 적는다. 장치 이름은 페어링 뒤 테스트 메시지의 보낸 쪽(`<터미널> on <장치 이름>`)에서 확인한다.
     - 이 규칙의 상대에게 보낼 때는 `--to` 가 저장소 설정에 지금 적힌 주소인지만 보고, 받을 때는 보낸 쪽의 장치 이름으로 알아본다. 그 밖의 검사는 같다.
     - 상대의 코디네이터 터미널이 바뀌면 상대가 `[orch 주소 변경]` 메시지를 보내고, `--sync` 가 저장소 설정의 `coordinator` 를 새 값으로 바꾼 뒤 `HANDOFF-ADDRESS` 로 알린다. 머신 정책은 바뀌지 않는다. 상대가 새 터미널에서 보낸 인계와 회신을 받았을 때도 같은 방법으로 바꾼다.
     - 이 인스턴스의 코디네이터 터미널이 바뀌면 `orch loop start` 가 진행 중인 기능이 걸린 상대에게 같은 메시지를 보낸다(`ADDRESS-NOTICE`).
     - 등록되지 않은 장치가 보낸 메시지가 있으면 `orch doctor` 가 `PEER-DEVICE-UNKNOWN` 으로 알린다.
3. 새 Claude 세션을 열고 그 저장소에서 점검한다. 모든 줄이 `OK` 여야 한다.

```bash
node "$(dirname "$(command -v orca)")/multi-mac-check.ts"
```

`FAIL` 줄은 안내대로 고치고 새 세션에서 다시 점검한다. 모듈을 찾지 못하거나 `FAIL PATH 의 orca` 면 래퍼가 PATH 에 없거나 설치본과 다른 버전이다.

## 상주 루프의 PR 처리

상대 인스턴스를 등록한 저장소의 상주 루프는 이 인스턴스가 띄웠거나 맡은 브랜치의 PR 만 충돌 알림과 자동 머지 대상으로 삼는다. 건너뛴 PR 은 `loop.log` 의 `PEER-PR-SKIP` 으로 본다.

## 양쪽 인스턴스 확인

정식 훅을 머지하고 양쪽 인스턴스의 플러그인을 갱신한 뒤 코디네이터가 각 인스턴스에서 한다. 이 확인을 마치기 전에는 임시 훅을 지우지 않는다.

1. 점검 명령이 모두 `OK` 다.
2. 등록한 상대 코디네이터로 테스트 메시지를 send 하면 통과한다.
3. 상대 환경으로 `orca terminal list --environment <상대>` 를 부르면 훅이 거부한다.
4. 훅이 보지 못하는 하위 프로세스로 부른다. `node -e "process.exit(require('child_process').spawnSync('orca',['terminal','list','--on','<상대>'],{stdio:'inherit'}).status)"; echo $?` 가 126 이다.
5. 허용 목록 밖 저장소에서 2 를 부르면 거부한다.

## 맡음과 인계

GitHub 이슈를 연결한 보드 항목(`issue` 칸)만 대상이다. 규칙의 원본은 [이슈 추적의 맡음 규칙](../../../docs/features/orch/issue-tracking/spec.md#맡음-규칙), 판정은 `scripts/lib/distribution/claims.ts` 머리 주석이다.

명령은 `orch board claim`, `unclaim`, `handoff` 이고 쓰임은 각 `--help` 가 보여 준다. 받은 요청과 회신은 `orch board handoff --sync` 로 처리하고, 분배를 켠 저장소의 상주 루프는 스스로 처리한다. 자동으로 넘긴 곳은 `orch distribute status` 로 본다.

- 이슈를 만들거나 붙인 코디네이터가 바로 맡는다([보드의 기능 이슈](board.md#이슈와-맡은-쪽)). 이슈 기능은 머신 정책의 `owner` 와 `self` 가 필요하다.
- 넘기는 요약에 코드, 파일 경로, 비공개 낱말을 넣지 않는다.
- 인계 중에는 양쪽이 새 작업을 보류한다. 자동 해제와 취소 명령이 없으므로, 상대가 답하지 않으면 같은 인계를 다시 보내고 급하면 사용자가 양쪽 보드와 이슈를 보고 정리한다.
- 일하는 worker 가 있는 항목은 `--prepare`, worker 닫기와 push, `--summary` 순서로 넘긴다. 넘기지 않기로 했으면 `--prepare --cancel` 로 푼다.
- 업무에서 연결한 이슈는 받는 저장소의 `issues.link_from_task` 가 꺼져 있으면 열린 채로 남는다.
- 자동 인계는 지시서 본문만 보낸다. 본문이 이 인스턴스에만 있는 파일을 가리키면 `DISTRIBUTE-HELD <항목> local-file` 로 알리므로, 필요한 내용을 지시서에 옮기거나 저장소에 커밋한다.
- 사람 없는 원격 인스턴스는 사용자 질문을 `orch relay ask` 로 넘긴 맥에 전한다. 맥 쪽은 받은 블록을 그대로 사용자에게 물어 `orch relay answer <번호>` 로 답하고, 원격 쪽은 [사람 없는 인스턴스의 코디네이터](unattended.md)를 따른다.
- `HANDOFF-SKIP` 은 상대 등록이나 머신 정책을 고친 뒤 `--sync` 를 다시 돌리면 처리한다.
- `--sync` 의 보낸 쪽 확인만으로는 위조를 막지 못하고, 이슈의 맡음 댓글이 마지막 확인이다.
