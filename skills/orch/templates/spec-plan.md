---
version: 1
kind: work
branch: "plan/{{기능}}-pr1"
common: "{{SPECS_DIR}}/spec-common.md"
worker:
  agent: "{{에이전트}}"
  model: "{{모델}}"
  effort: "{{effort}}"
  row: "design"
  reason: "{{선택한 이유}}"
board:
  id: "{{보드 항목 id}}"
loop:
  spec: "{{기능 스펙 경로}}"
  stages: "plan"
  plan_handoff: true
permissions: []
public:
  summary: "{{공개 이슈에 쓸, 무엇이 달라지는지 한두 문장}}"
  done: ["{{공개 이슈에 쓸, 끝나는 조건}}"]
---
# {{기능 제목}} 구현 계획

<!-- {{채울 것: 칸을 고른 뒤 이 안내 주석을 지운다}}
- 구현과 따로 계획만 받을 때 쓴다. 머지할 변경이 없어 PR 없이 끝나므로 paths 를 적지 않고 PR 생성을 허락하지 않는다. PR 을 연다고 적으면 orch spec lint 가 막는다. 띄울 때 --no-pr 를 준다.
- 계획을 둘 자리는 시작 메시지가 알리므로 적지 않는다.
- public: 이 기능의 GitHub 이슈에 그대로 공개된다. 계획이 아니라 기능이 끝나면 무엇이 달라지는지를 처음 보는 사람이 알게 쓰고, 비공개 이름과 운영 정보는 적지 않는다. 이슈를 만들지 않는 저장소나 이슈가 이미 있는 항목이면 지운다.
- worker 는 다른 worker 를 띄우지 못한다. 한 worker 에게 계획 여럿과 워크트리 준비를 맡기면, 계획마다 ready: <계획> <워크트리 절대경로> <지시서 절대경로> 를 orch worker report --body 로 보내게 하고 코디네이터가 띄운다.
- 보고를 받으면 묻지 않고 구현 지시서에 계획 경로를 적어 새 worker 를 띄운다. PR 여럿이면 앞 PR 이 머지된 뒤 다음 계획을 구체화한다.
-->

## 할 일

1. plan 스킬로 {{스펙 경로}}, {{설계 경로}} 를 읽고 {{맡은 PR}} 의 계획을 만든다.
2. 계획은 시작 메시지가 알린 계획 폴더에 둔다. push 하지 않는다.

## 완료 기준

- 계획 검사와 critic 검토를 통과한다.
- worker_done 첫 줄은 `완료:` 로 시작하고 계획의 절대경로를 적는다.
