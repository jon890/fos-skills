# 잘못 등록한 리뷰의 복구

리뷰를 잘못 등록했을 때만 읽는다.

댓글을 지우고 올바른 본문으로 다시 등록한다. 다시 등록할 때도 [write.md](write.md) 의 등록 조건을 따른다. 댓글 하나만 단 리뷰는 그 댓글을 지우면 함께 사라진다. 사용자에게 무엇을 왜 지웠는지 알린다.
`gh api` 는 git remote 가 아니라 기본 호스트를 보므로 호스트를 넘긴다. 빠뜨리면 사내 GitHub Enterprise 에서 `Not Found` 가 난다.

```bash
COMMENT_ID=""  # 지울 댓글 id
gh api --hostname "$(node "$SKILL_DIR/scripts/gh_host.ts" "$OWNER" "$REPO")" "repos/$OWNER/$REPO/pulls/comments/$COMMENT_ID" -X DELETE
```
