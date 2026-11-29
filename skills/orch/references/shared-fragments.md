# 저장소 공통 지침 조각

공통 원본은 [fragments 폴더](../fragments/)에서 관리한다. 새 원본이 배포되면 orch 번들을 갱신한다.

새 조각을 도입할 때는 해당 저장소 메인 세션이 작업 워크트리의 `AGENTS.md` 에 표지를 붙인다. 표지는 들여쓰기 없이 적고 이름은 원본 파일 이름에서 `.md` 를 뺀 값으로 쓴다.

```markdown
<!-- orch-fragment: code-review begin -->
<!-- orch-fragment: code-review end -->
```

리뷰에서는 「Code Review Rules」 제목 아래에 표지를 붙인다. 저장소가 특히 확인할 항목은 같은 절의 표지 아래에 둔다. 공통 문구를 갱신할 때는 원본을 고치고 새 번들을 배포한다.
표지를 코드 예시로 문서에 적을 때는 코드 블록을 여는 줄과 닫는 줄을 함께 적는다.

doctor 가 `FRAGMENT-STALE` 을 표시하면 해당 워크트리에서 `orch fragments sync` 로 차이를 보고, `orch fragments sync --apply` 로 반영한다. `orch doctor` 에서 `FRAGMENT-OK` 를 확인한 뒤 해당 저장소 PR 을 연다.

`FRAGMENT-INVALID` 면 출력에 표시된 파일과 줄의 표지 짝 또는 원본을 확인한다. 적용 명령은 표지 형식과 원본 오류를 모두 해결한 뒤 다시 실행한다.
