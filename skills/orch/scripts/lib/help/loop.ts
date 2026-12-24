// loop 묶음의 도움말. 사용법과 옵션, 종료 코드만 담고 판정과 출력 줄의 설명은 loop/orch-loop.ts 와 loop/stalled-workers.ts 머리 주석에 둔다.
import type { HelpDoc } from "./format.ts"
import type { NextRule } from "./next.ts"
import { shQuote } from "../py.ts"

const REPO: [string, string] = ["--repo", "대상 저장소(기본 주 checkout)"]
const RUN: [string, string] = ["--run", "Run(기본 이 터미널의 Run, 없으면 finish.run)"]
const SPECS: [string, string] = ["--specs-dir", "정리에 넘길 지시서 폴더(기본 finish.specs_dir)"]

// `orch loop --help` 의 동작 목록 뒤에 붙는 글. 루프와 worker 를 묶을 Run 을 고르는 법이다
export const LOOP_GUIDE = `Run 고르기
  worker 와 루프는 지금 묶인 Run 하나에 띄운다. \`orca orchestration run-current\` 로 본다.
  비었을 때만 \`orca orchestration run-create --objective "<목표 한 문장>"\` 으로 만들고 \`orch loop start --run <Run>\` 을 부른다. 만든 Run 에는 바로 묶이므로 run-use 를 부르지 않는다.
  consumer_fenced 로 거절되면 그 명령에 --run <Run> 을 붙인다. 그래도 거절되면 \`orca orchestration run-list\` 로 살아 있는 다른 Run 을 본다.
  \`run-use --id <Run>\` 은 다른 Run 의 메일을 끊는다. 그렇게 알리고 사용자가 고른 뒤에만 부른다.
worker 가 도는 동안
  질문과 보고가 오면 Orca 가 깨우므로 따로 기다리지 않는다. 사용자와 대화 중이면 사용자 답을 먼저 한다.
`

export const LOOP_HELP: Record<string, HelpDoc> = {
  "loop start": {
    command: "orch loop start",
    purpose:
      "상주 루프를 띄우거나 이 Run 을 등록한다. 저장소마다 한 번 부르고 턴을 끝내면, worker 의 질문과 보고, CI 실패, 머지 결과가 올 때 Orca 가 깨운다. 따로 기다리는 명령은 없다. 새 세션, 압축, 계정 전환 뒤에는 orch status 로 살아 있는지 본다.",
    args: "[--take-over --confirmed <사용자 답>] [옵션]",
    options: [
      ["--take-over", "다른 메인이나 앞 터미널에서 루프를 넘겨받는다. 사용자가 확인한 뒤에만 쓴다. 메인이 둘이면 질문을 놓치거나 답이 두 번 간다"],
      ["--confirmed", "넘겨받기를 확인한 사용자의 답"],
      RUN,
      REPO,
      SPECS,
    ],
    exit: "0 띄웠거나 합류했다, 1 실패, 2 사용법 오류, 4 이미 돈다, 5 터미널이 묶인 Run 이 다르다, 6 다른 메인이 있거나 앞 코디네이터가 일한다",
  },
  "loop stop": {
    command: "orch loop stop",
    purpose: "이 Run 의 등록을 빼고, 남은 Run 이 없으면 루프를 멈춘다. worker 는 계속 돈다. 다른 Run 의 루프는 멈추지 않는다.",
    args: "[--all] [--force] [옵션]",
    options: [["--all", "등록된 Run 을 모두 뺀다"], ["--force", "다른 Run 의 루프도 멈춘다. 사용자가 직접 멈추라고 했을 때만 쓴다"], RUN, REPO],
    exit: "0 멈췄거나 등록을 뺐거나 이미 없다, 1 멈추지 못했다, 2 사용법 오류, 5 다른 Run 의 루프라 그대로 두었다",
  },
  "loop status": {
    command: "orch loop status",
    purpose: "루프가 살아 있는지 본다. bundle= 은 루프가 도는 플러그인 버전이다.",
    args: "[--repo DIR]",
    options: [REPO],
    exit: "0 LOOP-ALIVE, 1 LOOP-DEAD, 2 사용법 오류",
  },
  "loop run": {
    command: "orch loop run",
    purpose: "지금 프로세스에서 틱을 돈다. 테스트와 진단용이다. 평소에는 loop start 를 쓴다.",
    args: "[--once] [옵션]",
    options: [["--once", "한 틱만 돈다"], RUN, REPO, SPECS],
    exit: "0 끝났다, 1 실패, 2 사용법 오류, 4 다른 루프가 돈다",
  },
  "loop stalled": {
    command: "orch loop stalled",
    purpose: "움직임이 멈춘 worker 와 worker 없이 멈춘 보드 단계를 본다. 고치지 않는다.",
    args: "[--idle-min 분] [--json] [옵션]",
    options: [
      ["--idle-min", "멈춘 것으로 볼 분(기본 pipeline.idle_min). 0 이면 끝난 프로세스만 본다"],
      ["--json", "JSON 한 줄로 낸다"],
      ["--run", "볼 Run. 여러 번 준다(기본 루프에 등록된 Run)"],
      REPO,
    ],
    exit: "0 멈춘 것이 없다, 1 읽지 못한 것이 있다, 2 사용법 오류, 3 멈춘 것이 있다",
  },
}

const PUBLIC = "delivery_id 가 knowledge-public- 으로 시작하면 상주 루프가 받고 닫으니 답하지 않는다"
const TAKEOVER = "일은 MAIN-REQUEST 줄로 요청한다. 사용자가 넘겨받기를 확인했을 때만 TAKEOVER-WITH 줄을 쓴다"

// loop 명령의 판정 줄에 붙일 할 일. 짧은 출력에서만 붙인다(긴 출력에는 `안내:` 줄이 따로 있다)
export const LOOP_NEXT: NextRule[] = [
  [/^LOOP-DEAD /, "`orch loop start`"],
  [/^LOOP-RUNS-BUSY /, "다른 세션이 등록을 바꾸는 중이다. 잠시 뒤 다시 부른다"],
  [/^LOOP-START-FENCED (\S+) \S+ loop$/, (m) => `도는 루프가 맡은 Run 이 모두 빠진 뒤 Run ${m[1]} 의 코디네이터 터미널에서 다시 부른다`],
  [/^LOOP-START-FENCED (\S+) /, (m) => `Run ${m[1]} 의 코디네이터 터미널에서 부른다`],
  [/^LOOP-START-FAIL /, "이유를 해결하고 다시 부른다. 자세한 기록은 `orch paths state/loop.log` 가 낸 파일"],
  [/^LOOP-REPLACE-HELD /, "이 세션은 코디네이터를 맡지 않는다. LOOP-REBIND 줄로 Run 을 앞 터미널에 되돌린다. 사용자가 넘겨받기를 확인했을 때만 TAKEOVER-WITH 줄을 쓴다"],
  [/^LOOP-LEGACY /, "이 루프는 Run 하나만 맡는 옛 버전이다. 띄운 세션에서 `orch loop stop` 뒤 `orch loop start`"],
  [/^MAIN-EXISTS /, TAKEOVER],
  [/^TAKEOVER-CONFIRM /, "메인이 살아 있다. 넘겨받으면 그 Run 이 이 저장소 루프에서 빠진다고 사용자에게 알리고 묻는다. 대신 답하지 않는다. 받은 답을 TAKEOVER-WITH 줄에 넣는다"],
  [/^MAIN-UNKNOWN /, "루프를 넘겨받지 않았다. Orca 가 응답하면 다시 부른다"],
  [/^LOOP-START-UNBOUND /, "이 터미널이 Run 에 묶이지 않았다. 이 세션이 메인을 맡을 때만 LOOP-REBIND 줄의 명령을 부르고, 그 명령에 `loop start` 가 없으면 이어서 `orch loop start` 를 부른다"],
  [/^RUN-LOOKUP-UNKNOWN /, "Orca 가 응답하는지 확인한 뒤 위 명령을 부른다"],
  [/^TAKEOVER-FAIL stop$/, "등록은 그대로다. 위 줄의 pid 를 확인한 뒤 다시 부른다"],
  [/^TAKEOVER-FAIL start$/, "이 Run 이 이미 메인이다. 같은 명령을 다시 부른다"],
  [/^WORKER-NOT-MOVED /, "이 worker 는 앞 Run 에 남았다. `orch status` 의 OLD-RUN-WORKER 줄에서 마지막 보고를 보고, 작업이 끝나 쉬면 메인 세션에서 `orch loop start` 를 다시 불러 옮긴다"],
  [/^WORKER-MOVE-FAIL (\S+) (.+)$/, (m) => `\`orch worker adopt --apply ${m[1]} --spec ${shQuote(m[2])}\``],
  [/^REQUEST-OPEN R(\d+) sent /, (m) => `앞 메인이 답하지 않은 요청이다. \`orch request get --repo <이 저장소> --id ${m[1]} --json\` 으로 읽고 \`orch request accept --help\` 대로 답한다. ${PUBLIC}`],
  [/^REQUEST-OPEN R(\d+) /, (m) => `앞 메인이 끝내지 않은 요청이다. \`orch request get --repo <이 저장소> --id ${m[1]} --json\` 으로 읽고 이어 맡는다. ${PUBLIC}`],
  [/^TAKEOVER-BUSY /, "다른 세션이 넘겨받는 중이다. 끝난 뒤 다시 부른다"],
  [/^LOOP-STOP-SHARED /, "자기 Run 만 빼려면 `orch loop stop --run <Run>`"],
  [/^LOOP-STOP-FOREIGN /, "LOOP-STOP-NOTIFY 줄로 그 Run 의 코디네이터에게 알린다. `--force` 는 사용자가 직접 멈추라고 했을 때만 쓴다"],
  [/^LOOP-STOP-TIMEOUT (\S+)/, (m) => `\`ps -p ${m[1]} -o command=\` 가 이 저장소의 루프인지 확인한 뒤 \`kill -TERM ${m[1]}\``],
  [/^LOOP-STOP-UNKNOWN (\S+)/, (m) => `\`ps -p ${m[1]} -o command=\` 로 루프인지 확인하고 다시 부른다`],
  [/^LOOP-STOP-BUSY /, "다른 세션이 등록을 바꾸는 중이다. 잠시 뒤 다시 부른다"],
]
