---
version: 1
kind: work
branch: "review/{{비교 id}}-{{건 번호}}-{{claude 또는 codex}}"
common: "{{SPECS_DIR}}/spec-common.md"
worker:
  agent: "{{에이전트}}"
  model: "{{모델}}"
  effort: "{{effort}}"
  row: review
  reason: "숨긴 리뷰는 Claude 와 Codex 리뷰어가 하나씩 본다"
board: { id: "{{비교 id}}" }
loop: { none: "두 결과 가운데 머지할 쪽을 고르는 리뷰라 기능 구현이 아니다" }
permissions: []
---
# 같은 일 두 결과의 숨긴 리뷰 ({{비교 id}} {{건 번호}}/5)

<!-- 모델 비교의 숨긴 리뷰 지시서 틀이다. 절차는 skills/orch/references/model-compare.md 의 「숨긴 리뷰」 가 소유한다. -->
<!-- Claude 리뷰어와 Codex 리뷰어에 한 벌씩 쓴다. 두 지시서는 프론트매터의 branch 와 worker 만 다르다. -->
<!-- 모델 이름, PR 번호, 브랜치 이름, 원래 지시서 경로, 순서 파일 경로를 적지 않는다. 리뷰어가 어느 모델의 결과인지 알면 숨긴 리뷰가 아니다. -->
<!-- 비교 id 에는 모델 이름이 없다(compare-<행>-<시작 날짜>-<번호>). 원래 지시서는 모델 이름이 든 두 칸을 뺀 사본(리뷰 폴더의 spec.md)으로 넘긴다. -->
<!-- experiment 칸은 쓰지 않는다. 비교 후보의 모델 이름이 리뷰어에게 보이고, 새로 띄우는 지시서의 experiment 칸은 launch 가 거절한다. -->
<!-- permissions 는 비워 둔다. PR 을 열지 않고 GitHub 에 게시하지 않는다. 파일을 고치지 않아 paths 도 적지 않는다. -->

## 배경

- 같은 지시서를 두 worker 가 따로 구현했다. 결과는 A, B 두 diff 다. 어느 쪽을 누가 만들었는지는 알리지 않는다.
- 리뷰 폴더: {{리뷰 폴더 절대경로}} (`spec.md`, `A.diff`, `B.diff`). `spec.md` 는 두 worker 가 받은 지시서 본문이다.

## 할 일

1. 리뷰 폴더의 `spec.md` 를 읽고 두 diff 를 읽는다. 리뷰 폴더 밖의 handoff 파일, 두 PR, 원격 브랜치는 찾지 않는다.
2. 정확성, 지시서 범위를 지켰는지, 테스트와 문서, 설계와 읽기 쉬움을 본다. 코드를 고치거나 커밋하지 않고, PR 을 열거나 GitHub 에 게시하지 않는다.
3. 하나만 머지할 수 있다면 어느 쪽을 머지할지 고른다. 비슷해도 하나를 고른다.

## 완료 기준

- `worker_done` 을 보낸다. 본문 첫 줄은 `완료: A` 또는 `완료: B` 다.
- 둘째 줄부터 고른 이유를 세 줄 이내로 적고, 두 쪽의 P1·P2 지적이 있으면 쪽마다 한 줄로 적는다.
