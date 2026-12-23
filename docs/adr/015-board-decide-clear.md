# ADR-015: 보드의 결정 필요는 남은 줄과 남은 질문만 센다

- **status**: `accepted`
- **영역**: `board`
- **결정**: 보드의 결정 필요 수는 decide 항목의 끝나지 않은 줄(줄이 없으면 항목 하나)과 답하지 않은 worker 질문만 센다.
  답한 줄은 `board.ts mark` 로 끝내고, decide 항목의 줄이 모두 끝나면 그 항목은 done 이 된다.
  worker 질문은 그 thread 에 worker 쪽으로 간 메시지가 있으면 답한 것으로 본다. 보낸 사람이 Run 인지 코디네이터 터미널인지는 보지 않는다.
  같은 worker 의 미답변 질문은 가장 최근 것 하나로 센다.
  사용자 요청 2026-10-26.
- **나눔(2026-12-03)**: 같은 일을 이어 가는 worker 의 보드 항목 처리(중간 과정, done 항목 다시 열기, 충돌 후속 지시서)도 처음에는 이 ADR 에 함께 있었다. 한 ADR 에 관심사 하나만 두려고 [ADR-042](042-board-intermediate-workers.md) 로 옮겼다.
- **예외(2026-12-11)**: 코디네이터 Run(`run:<Run>`)이 보낸 Orca 자동 안내 세 본문은 worker 쪽으로 갔어도 답으로 세지 않는다. 본문 원문은 `skills/orch/scripts/core/questions.ts` 가 갖는다. 같은 문장을 다른 발신자가 보내면 답이다. Run 이 보낸 다른 본문과 코디네이터 터미널의 답은 지금처럼 답이다.
- **맥락**: board-decide 가 답을 받아도 줄과 항목이 남아 결정 필요 수가 줄지 않았다. `board.ts list` 와 `steps` 가 번호 없는 줄을 보이지 않아,
  코디네이터가 줄이 있는 모음 항목을 빈 항목으로 잘못 읽었다.
  코디네이터 터미널에서 `orca orchestration reply` 로 답하면 회신의 보낸 사람이 `term_*` 이고, `--from run:<Run>` 은 터미널 증명 때문에 거절된다.
  창은 Run 이 보낸 회신만 답으로 셌고, 질문을 보낸 터미널의 inbox 만 읽었다. 회신은 `dispatch:<그 터미널의 dispatch>` 로 가서 그 조회에 나오지 않는다.
  그래서 답한 질문 4건이 계속 결정 필요로 남았고, 그중 2건은 worker 가 답을 못 받아 다시 보낸 것이었다.
- **대안 기각**:
  - `steps` 의 JSON 에 번호 없는 줄을 더한다. `board-sync.ts` 와 `launch-worker.ts` 가 그 목록의 길이와 번호로 단계를 판정해, 참고 줄만 있는 항목을 단계가 있는 항목으로 읽는다.
    그래서 JSON 은 그대로 두고 단계가 아닌 줄은 stderr 에 낸다.
  - `step` 이 번호 없는 줄도 끝내게 한다. 단계 번호와 줄 번호가 섞여 `step 3` 이 어느 줄인지 정할 수 없다.
  - 회신을 전체 inbox 에서 찾는다. 기록이 수천 건이라 창이 45초마다 읽기에는 무겁다. 질문마다 그 worker 의 handle 만 읽는다.
  - 다시 보낸 질문을 본문 비교로 묶는다. worker 가 앞 질문을 줄이거나 덧붙여 다시 보내 본문이 같지 않다. `ask` 는 답을 받을 때까지 막히므로 worker 하나에 열린 질문은 하나다.
- **결과**:
  - 얻는 것: 답한 결정과 질문이 다음 조회에서 창에서 빠진다. 코디네이터가 `list` 만으로 모음 항목의 줄과 완료 여부를 본다.
  - 감당할 것: worker 쪽으로 간 메시지는 모두 답으로 센다. 코디네이터가 답 대신 상태만 물어도 그 질문은 빠진다.
  - 감당할 것: 같은 worker 가 서로 다른 질문을 `send --type question` 으로 연달아 보내면 마지막 하나만 보인다. 창은 「다시 보냄 n」 으로 묶인 수를 알린다.
- **적용 범위**: 줄 명령은 `work-board/bin/board.ts`, 창의 질문 판정은 `work-board/hooks/register.js` 의 `queryQuestions` 와 `parseQuestions`,
  orch 질문 감시(`watch-questions`, `orch-loop` 의 재알림)의 같은 판정은 `orch/scripts/lib/questions.ts` 의 `unanswered` 와 `snapshot` 이 소유한다.
