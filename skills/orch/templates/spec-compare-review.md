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

<!-- {{채울 것: 칸을 채운 뒤 이 안내 주석을 지운다. 순서 파일 경로와 비교하는 모델이 적혀 있어 리뷰어가 읽으면 안 된다}}
두 모델 비교의 숨긴 리뷰를 맡기는 순서다. 비교 전체의 순서와 판단은 templates/model-compare-record.md 에 있다.
1. 섞을 순서를 정한다. `node -e "console.log(Math.random() < 0.5 ? 'base=A' : 'base=B')"` 의 결과를 `"$(orch paths root)/data/<보드 항목 id>/compare-keys/<비교 id>-<건 번호>.txt"` 에 적는다.
   `base=A` 는 A.diff 가 지금 모델의 PR 이고 B.diff 가 후보 모델의 PR 이라는 뜻이다. `base=B` 는 그 반대다. 결과를 풀 때도 이 뜻으로 읽는다.
2. 리뷰 폴더 `"$(orch paths root)/data/<보드 항목 id>/<비교 id>-<건 번호>/"` 에 `gh pr diff <PR>` 출력을 순서 파일대로 A.diff, B.diff 로 둔다. 커밋 메시지, PR 번호, 브랜치 이름은 모델을 드러내므로 넣지 않는다.
   원래 지시서에서 branch 와 worker 칸을 뺀 본문을 같은 폴더의 spec.md 로 둔다. 두 칸에 모델 이름이 있다.
3. Claude 리뷰어와 Codex 리뷰어의 지시서를 한 벌씩 써서 띄운다. 프론트매터의 branch 와 worker 만 다르다.
   모델 이름, PR 번호, 브랜치 이름, 원래 지시서 경로, 순서 파일 경로를 적지 않는다. experiment 칸도 쓰지 않는다. 후보 모델 이름이 보인다.
   permissions 는 비워 두고 paths 는 적지 않는다. PR 을 열거나 GitHub 에 게시하지 않고 파일을 고치지 않는다.
4. 두 리뷰어가 같은 쪽을 고른 건만 그 쪽의 이김으로 센다. 다르면 갈림이고, 머지할 쪽은 model-compare-record.md 의 "머지" 로 정한다.
-->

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
