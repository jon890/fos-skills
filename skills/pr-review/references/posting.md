# 등록

조회와 등록, 답글, 수정은 스크립트로 한다. 모드와 인자, 종료 코드는 각 파일의 머리 주석이 소유한다. `$SKILL_DIR` 은 이 스킬 폴더다.

```bash
node "$SKILL_DIR/scripts/gh-review-list.ts" "$OWNER/$REPO" "$PR"
node "$SKILL_DIR/scripts/gh-review-post.ts" --human-reviewed --batch <인자>
```

**`--human-reviewed` 는 사용자가 미리보기를 보고 등록을 확인했을 때만 맨 앞에 붙인다.**
붙이면 끝 안내가 「등록 전에 사람이 확인했습니다」 가 된다. 사람이 보지 않은 자동 등록(orch 리뷰 worker)에 붙이면 사실과 다른 확인 표기가 공개 PR 에 남는다.

스크립트는 `COMMENT` 로만 등록한다. `APPROVE` 나 `REQUEST_CHANGES` 는 사용자가 명시적으로 요청했을 때만 쓴다.

## 줄 위치

줄 번호는 PR head 의 **새 파일 기준**이고 diff 의 추가한 줄이나 앞뒤 문맥 줄이어야 한다. 이름이 바뀐 파일은 새 이름을 쓴다.
patch 가 없는 파일은 스크립트가 거절한다. GitHub 화면에서 파일 단위 댓글로 남긴다.

「등록 완료」 가 나온 뒤에 0 이 아닌 코드로 끝났으면 리뷰는 이미 등록됐다. 같은 명령을 다시 돌리면 중복으로 등록된다.
경고가 있으면 인라인 일부가 줄에 붙지 않은 것이니 그 줄이 diff 에 있는지 확인하고, 없으면 등록 뒤 조회가 실패한 것이니 PR 에서 직접 확인한다.
직접 조회해 확인할 때는 `pulls/{N}/comments` 를 본다. `reviews/{id}/comments` 는 줄에 정상으로 붙은 댓글도 `line: null` 로 준다.

## 잘못 등록했을 때

댓글을 지우고 올바른 본문으로 다시 등록한다. 댓글 하나만 단 리뷰는 그 댓글을 지우면 함께 사라진다. 사용자에게 무엇을 왜 지웠는지 알린다.
`gh api` 는 git remote 가 아니라 기본 호스트를 보므로 호스트를 넘긴다. 빠뜨리면 사내 GitHub Enterprise 에서 `Not Found` 가 난다.

```bash
COMMENT_ID=""  # 지울 댓글 id
gh api --hostname "$(node "$SKILL_DIR/scripts/gh-host.ts")" "repos/$OWNER/$REPO/pulls/comments/$COMMENT_ID" -X DELETE
```

## 자동 링크

`#숫자` 는 자동으로 다른 이슈나 PR 로 링크된다.

- 다른 PR 이나 이슈를 가리킬 때는 백틱 없이 `#102`, 다른 저장소면 `owner/repo#102` 로 쓴다. `PR 102` 나 백틱으로 감싼 번호는 링크가 걸리지 않는다.
- 리뷰 항목 번호처럼 PR 이 아닌 번호에는 `#` 을 붙이지 않는다. 붙여야 하면 백틱으로 감싼다.
