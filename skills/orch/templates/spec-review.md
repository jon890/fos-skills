---
version: 1
kind: review
pr: {{N}}
branch: {{리뷰 브랜치}}
common: {{공통 지시서}}
worker:
  agent: {{에이전트}}
  model: {{모델}}
  effort: {{effort}}
  row: review
  reason: {{구현한 제공자와 다른 제공자를 고른 이유}}
board: {}
loop: {none: PR 리뷰}
permissions: [review-comment]
---
# {{PR 제목}} 리뷰 (PR #{{N}})

## 배경

- {{PR 이 하는 일 한 줄과 링크}}
- 구현한 쪽: {{에이전트와 모델}}. 리뷰는 다른 제공자에게 맡길 계획이다. 한도 때문에 구현한 쪽과 같은 제공자로 시작하면 리뷰 요약에 표시한다.

## 범위

{{리뷰 범위}}

## 할 일

1. worker 는 fetch 하지 않고 준비된 HEAD(PR head)를 리뷰한다. 브랜치를 만들거나 `git fetch origin pull/{{N}}/head` 를 부르지 않는다.

   - Claude 리뷰 실패로 맡은 Codex 리뷰는 등록 전에 HEAD와 검토 범위를 다시 확인한다. 기준 브랜치 merge만 있어도 SHA나 범위가 달라졌으면 등록을 보류하고 작업반장에게 알린다.
   - 일반 리뷰를 등록할 때 PR 의 지금 HEAD 가 준비된 HEAD 와 다르면 그 사이 커밋을 본다. 기준 브랜치 merge 만 더한 HEAD 면 묻지 않고 그대로 진행해 지금 PR 에 등록한다.
     자동 머지가 그런 HEAD 에 앞 판정을 인정한다. `git log --no-merges <준비된 HEAD>..<지금 HEAD> --not origin/<기준 브랜치>` 가 비었으면 merge 만 더한 것이다. 이 확인에 필요한 fetch 는 해도 된다.
     다른 커밋이 끼었으면 ask 로 알린다.

2. `## 범위` 절이 정한 변경과 그 호출 쪽을 읽고 정확성, 회귀, 누락된 테스트와 문서를 본다. 코드를 고치거나 커밋하지 않는다.
3. 등록하기 전에 `pr-review` 스킬의 `checkout_pr.ts --check {{N}}` 으로 누구의 PR 인지 확인한다.
   0(내 PR)이면 바로 등록한다. 4(다른 사람의 PR)나 5(확인하지 못함)면 `content-preview` 스킬로 미리보기를 만들고, `orch worker ask` 로 그 경로를 보내 사용자가 확인했다는 답을 받은 뒤에만 등록한다.
   리뷰는 PR 에 COMMENT 로 등록한다. 본문은 첫 지시에서 안내한 임시 폴더에 쓴다. 승인(APPROVE)과 변경 요청(REQUEST_CHANGES)은 하지 않는다.
   PR head 를 꺼낸 리뷰 워크트리에서 `pr-review` 스킬의 `gh-review-post.ts` 를 실행한다. 스크립트가 현재 워크트리의 Git 정보에서 한도에 따른 리뷰 표시를 읽는다. `--human-reviewed` 는 사용자가 미리보기를 확인했을 때만 붙인다. 바로 등록할 때 붙이면 "사람이 확인했습니다" 라는 안내가 사실과 다르다.
4. 본문 머리에 등급별 건수 표를 둔다. `.orch/config.json` 의 `routing.review_pattern` 이 이 표를 읽으므로 칸 이름과 순서를 바꾸지 않는다. P0 지적은 행을 더하지 않고 P1 건수에 더한다.

   ```markdown
   | 등급 | 건수 |
   | --- | --- |
   | 🔴 P1 치명 | 0 |
   | 🟠 P2 높음 | 0 |
   | 🟡 P3 보통 | 0 |
   | 🔵 P4 낮음 | 0 |
   | ⚪ P5 참고 | 0 |
   ```

5. 표 아래에 지적을 등급 순으로 쓴다. 지적마다 파일과 줄, 실패 시나리오, 고칠 방향을 적는다. P0, P1, P2 는 차단이다.
6. `worker_done` 본문 첫 줄에 아래 형식으로 판정을 적는다. 앞에 다른 말을 붙이지 않는다.

   ```text
   판정: 머지 가능, 차단 0건, 권장 2건
   ```

   `판정: 수정 필요, 차단 N건, 권장 N건` 도 쓴다. 차단은 P0+P1+P2, 권장은 P3 이하다. 리뷰 링크는 그 줄 뒤에 줄을 바꿔 적는다.

## 완료 기준

- PR #{{N}} 에 COMMENT 리뷰를 등록하고, 첫 줄이 `판정:` 으로 시작하는 `worker_done` 을 보낸다. 리뷰 PR 은 이 worker 가 머지하지 않는다.
