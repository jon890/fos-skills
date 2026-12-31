// 보드 창의 요청문이 가리키는 절차의 원본이다. `orch board routine <이름>` 이 낸다.
// 요청문(extensions/work-board/hooks/register.js)에는 목표와 결과 모양만 두고, 방법은 여기 한 벌만 둔다.
// 여러 절차가 함께 쓰는 worker 규칙은 WORKER 에 한 번 적고 routineText 가 뒤에 붙인다. 날짜 대기의 규칙 한 줄(DATE_WAIT)은 모든 절차 끝에 붙인다. 질문의 형식은 `orch question --help` 가 갖는다.

const WORKER = [
  "worker 의 질문, 막힘, 자동 알림",
  "- worker 가 직접 올린 막힘은 먼저 확인해서 네가 처리할 수 있으면 처리한다. 사람이 정할 것만 결정으로 묻는다. 오늘 마무리(night) 중이면 묻지 않고 아침 목록에 모은다.",
  "- Orca 자동 알림(「Worker stopped without reporting」 같은 멈춤, 「Agent hit an error」 같은 오류)은 사용자에게 묻지 말고 처리한 결과만 한 줄로 알린다.",
  "- 자동 알림 가운데 계정 한도에 걸렸거나 터미널이 종료된 worker 는 묻지 말고 같은 워크트리에서 다시 띄운다(방법은 orch worker --help). 멈춘 worker 는 상태를 확인해 필요하면 깨운다.",
  "- 처리한 막힘은 이어갈 일이 있는 worker 면 원래 질문의 스레드에 답해 깨운다. 일이 끝난 worker 는 답장 대신 orca orchestration worker-release 해제로 닫는다. 답장은 끝난 worker 를 다시 깨운다.",
  "- 질문과 막힘의 답은 orch worker send --dispatch <id> --reply-to <질문 id> 로 원래 질문의 스레드에 보낸다. 보드가 스레드에 보낸 답만 「답함」 으로 세기 때문이다.",
  "- --reply-to 없는 send 는 질문이 없는 새 지시에만 쓴다. 답과 무관한 새 지시는 --no-reply 로 보낸다. 사용자가 정할 질문은 대신 답하지 말고 사용자에게 묻는다. 나머지 옵션은 orch worker send --help.",
].join("\n")

// 결정을 묻는 절차가 함께 쓰는 문장이다
const ASK = "같은 주제끼리 묶어 AskUserQuestion 으로 네 개씩, 남은 것이 없을 때까지 이어서 묻는다."
const ANSWER = '답을 받을 때마다 orch board answer <항목> [<줄>...] --text "<사용자의 답>" 으로 바로 비운다. 여러 항목의 답이 같으면 항목을 이어 적는다.'

// 일을 끝낼 때 확인 단계를 미루지 않는다(board-auto-advance 스펙 DECISION30)
const DATE_WAIT = "날짜 대기: 끝낼 때 「며칠 뒤 확인」 단계를 새로 만들지 않는다. 그때만 할 수 있거나 아무도 알려 주지 않는 일만 적고, 나머지는 지금 확인하거나 확인 없이 끝낸다."

type Routine = { title: string; steps: string[]; worker?: true }

const ROUTINES: Record<string, Routine> = {
  start: {
    title: "오늘 시작(s)",
    worker: true,
    steps: [
      "어제 미룬 결정과 아침에 확인하기로 한 목록을 모은다. 보드의 결정 필요(decide) 항목과 끝나지 않은 확인 단계, 어제 대화에서 미룬 결정, 답하지 않은 worker 질문을 찾아 맨 앞에 짧게 보인다. 새로 고침 후보와 `새로 고침:` 으로 시작하는 줄은 여기서 묻지 않는다. 정할 것 묻기(q)에서만 묻는다.",
      "이미 정했거나 사용자가 직접 할 일은 묻지 않고 결정 필요에서 뺀다. 이미 정한 줄은 orch board mark <항목> <줄> 로 끝내고, 직접 할 일은 orch board set <항목> wait 로 옮긴다.",
      `나머지는 ${ASK} ${ANSWER} 다 묻지 못했으면 다음 날로 넘기지 말고 오늘 다시 묻는다.`,
      "orch cleanup handoff --apply 로 끝난 지시서를 정리한다. 그다음 orch board audit --apply 로 보드 상태를 실제 PR, 이슈와 맞추고, 후보로만 낸 것은 실제 상태와 대조해 orch board 명령으로 고친다. done 항목은 orch board del --done 으로 비운다. 비운 다음 orch board tidy 를 돌리고 정리 전후의 항목 수와 바뀐 항목을 짧게 알린다. 묶을 후보가 나오면 비슷한 작업만 orch board tidy propose 로 묶어 사용자에게 한 번에 묻고, 사용자가 고른 것만 pick 으로 합친다. board.json 은 직접 고치지 않는다.",
      "남은 워크트리, 세션, 머지된 브랜치 정리는 상주 루프의 cleanup-sweep 이 맡는다. 루프가 정리하지 못하고 남긴 것만 알린다.",
      "orch loop status 로 상주 루프가 도는지 확인하고 꺼져 있으면 orch loop start 로 다시 띄운다. 쌓인 worker 보고도 처리한다.",
      "열린 PR 의 CI 와 리뷰, 막힌 것, 사용자가 정할 것을 짧게 보고하고 정할 것은 바로 묻는다.",
      "보드의 끝나지 않은 단계 가운데 확인 단계(배포 뒤 확인, 회차·지표 확인, 원격 검증)를 모은다. 지금 확인할 수 있는 것은 PR, 배포, 운영 상태와 대조해 확인하고 그 근거로 단계를 끝내거나 고친다. 확인하지 못한 것과 사람이 할 확인만 7번 보고와 함께 짧게 알린다.",
    ],
  },
  decide: {
    title: "정할 것 묻기(q)",
    worker: true,
    steps: [
      "orch board refresh --ask 를 부른다. 결과가 없거나 한 시간이 지났거나 실패했거나 미룬 대상만 다시 읽고, 이번에 읽은 근거로 확실한 것은 보드를 고친다. 항목마다 gh 를 따로 부르지 않는다.",
      "`뺌` 과 `미확인` 줄은 이유와 마지막 상태를 보여 주고 질문에서 뺀다. `대조` 줄은 사용자에게 바로 묻지 않는다. orch board conditions --pending 으로 자료를 읽고 answer 로 먼저 답한다. 자료로 알 수 없는 이슈만 이유와 함께 보고한다.",
      "명령이 고치지 않고 후보로만 낸 것은 실제 상태와 대조해 orch board 명령으로 고친다. 글에 나온 번호가 끝났다는 이유만으로 단계를 끝내지 않고, 읽지 못한 것은 고치지 않고 읽지 못했다고 적는다.",
      "명령이 낸 사용자가 할 것, 막고 있는 것, 진행 중, 이번에 정리한 것의 네 묶음을 표 하나로 짧게 보고한다. 막고 있는 것에는 원인마다 기다리는 항목을 적는다. 날짜를 기다리는 것은 모두 합쳐 한 줄로 줄이고, 사용자가 답할 것이 있는 것만 따로 적는다.",
      "남은 것 가운데 사용자가 정할 것만 모은다. 보드의 결정 필요(decide) 항목과 그 줄, 답하지 않은 worker 질문, `후보` 줄 가운데 사용자가 정할 것, 이번 대화에서 미룬 결정을 본다. 이미 정했거나 외부 답을 기다리는 것은 빼고 뺀 이유를 한 줄씩 적는다. `첫 목록` 이 있으면 체크할 조건과 닫을 이슈, 뺀 이슈를 사용자에게 보이고 시작해도 되는지 묻는다. 사용자가 허락한 뒤에만 메인 세션이 orch board conditions start --list <목록 번호> 를 부른다. 사용자가 뺀 이슈마다 --except <번호> 를 붙인다. 대조 답은 사용자의 허락이 아니다.",
      `orch question --help 의 형식으로 ${ASK} ${ANSWER}`,
      "답을 기다리는 worker 에게 답을 전한다. 지금 답을 받지 못한 새로 고침 후보는 결정 필요(decide) 항목에 `새로 고침:` 으로 시작하는 줄로 남긴다.",
    ],
  },
  night: {
    title: "오늘 마무리(n)",
    worker: true,
    steps: [
      "보드의 진행 중, 대기 중인 일과 열린 PR 을 모으고, 서로 막지 않는 일은 병렬로 계속 진행한다.",
      "오늘 사용자가 정한 원칙과 결정을 따라 대신 결정한다. 대신 정한 결정은 근거와 함께 기록해서 아침에 보인다.",
      "사람만 정할 수 있는 결정(되돌리기 어렵거나 돈, 권한, 공개 범위, 제품 방향을 바꾸는 것)은 진행을 막지 않는 선에서 미룬다. 미룬 결정은 보드의 결정 필요(decide) 항목에 배경, 선택지, 권장안과 함께 모아 아침의 오늘 시작이 바로 물을 수 있게 한다. 권장안이 「지금대로 두기」 인 것은 묻는 목록에 올리지 말고 2번처럼 대신 정한 결정으로 적는다. 이미 있는 질문에 덧붙이는 것은 새 항목을 만들지 말고 그 항목에 넣는다.",
      "머지, 정리, 다음 PR 띄우기는 평소대로 한다. 운영 쓰기와 외부 게시처럼 사람 승인이 필요한 일은 하지 않고 아침 목록에 올린다.",
    ],
  },
  wrapup: {
    title: "세션 끝내기(e)",
    steps: [
      "보드를 연 이 저장소에서 orch session wrapup 을 부른다. 처음에는 --force 를 붙이지 않는다.",
      "보고 전에 이 대화에서 적지 않은 지식이 있는지 점검해 orch knowledge add --criteria-checked 로 적거나, 적을 것이 없다고 보고에 적는다.",
      "바로 orch knowledge bundle 을 부른다. KNOWLEDGE-BUNDLE 줄이 있을 때만 그 줄의 `다음:` 에 따라 HTML 미리보기를 만들고 승인 카드를 올리거나 갱신한다. 사용자가 승인한 뒤에만 보낸다.",
      "묶을 후보가 없거나 보류만 있거나 내용이 같으면 카드 안내 없이 넘어간다. 준비나 등록이 실패하면 이유를 따로 보고하고, 마무리 명령의 루프 상태와 종료 코드는 그대로 쓴다.",
      "출력에 나온 묶음을 빠짐없이, 나온 차례대로 대화에 짧게 한 번만 보고한다. 없음인 묶음은 한 줄로 모은다.",
      "루프 상태가 BUSY 면 남은 일이 끝나길 기다렸다 다시 부를지, --force 로 루프를 강제로 끌지 사용자에게 묻는다. --force 는 사용자가 강제로 끄기를 고른 뒤에만 붙인다.",
      "루프 상태가 UNBOUND 나 FAILED 면 출력에 나온 이유를 알리고, 다시 부르기 전에 어떻게 할지 묻는다.",
    ],
  },
  feedback: {
    title: "피드백 반영(f)",
    steps: [
      "orch feedback collect 로 후보와 지금 보낼 수 있는 알림을 모아 보인다.",
      "판정할 후보는 orch feedback --help 의 순서에 따라 core 에 필요한지부터 판정하고, 후보나 기각으로 정한다. 보류로 두지 않는다.",
      "도구의 결함은 묻지 말고 고친 뒤 결과만 알린다. 일하는 방식, 비용, 사용자에게 보이는 절차가 달라지는 것만 근거와 권장안을 붙여 묻는다.",
      "고칠 후보는 지시서로 써서 worker 에게 맡기고, PR 머지와 플러그인 버전 올림을 확인한다.",
      "orch feedback notify 로 반영 또는 기각 결과를 원래 저장소에 알린다.",
    ],
  },
  check: {
    title: "진행 중 항목의 상태 확인(제목 클릭)",
    steps: [
      "PR·CI·배포·worker 보고·업무 상태와 대조해 지금 상태를 확인하고, 멈춰 있으면 다음 단계를 진행하거나 사용자가 정할 것을 묻는다.",
      "확인하지 못한 상태는 추측하지 말고 남긴다. 확인한 근거로 orch board set/step/add-step 명령으로 이 항목의 상태와 단계를 고친다.",
      'PR 줄의 진행과 기다림은 단계 줄을 더하지 말고 orch board pr-row <항목> <번호> --progress "<문구>" --wait "<문구>" 로 적는다.',
      "확인한 상태, 진행한 것, 사용자가 정할 것만 짧게 보고한다.",
    ],
  },
  resume: {
    title: "대기 항목의 재개(제목 클릭)",
    steps: [
      "기다리던 것(답, 결정, 배포, 외부 회신)이 왔는지 업무 댓글, 메신저, PR, 배포 상태로 확인한다.",
      "왔으면 그 내용으로 다음 단계를 진행하고 이 항목을 진행 중(doing)으로 올린다.",
      "아직 오지 않았으면 무엇을 누구에게 기다리는지 적고, 재촉하거나 우회할 방법을 제안한다.",
      "확인하지 못한 것은 추측하지 말고 남긴다. 확인한 근거로 orch board set/step/add-step 명령으로 이 항목의 상태와 단계를 고친다.",
      "확인한 것, 진행한 것, 사용자가 정할 것만 짧게 보고한다.",
    ],
  },
}

export const ROUTINE_NAMES = [...Object.keys(ROUTINES), "worker"]

// 모르는 이름이면 undefined 다
export function routineText(name: string): string | undefined {
  if (name === "worker") return `${WORKER}\n\n${DATE_WAIT}`
  if (!Object.hasOwn(ROUTINES, name)) return undefined
  const { title, steps, worker } = ROUTINES[name]
  const body = [title, ...steps.map((step, i) => `${i + 1}. ${step}`)].join("\n")
  return [body, ...(worker ? [WORKER] : []), DATE_WAIT].join("\n\n")
}
