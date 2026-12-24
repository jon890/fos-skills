# 리뷰 회신과 resolve

**대응 표의 지적 하나에 회신 하나를 단다.** 반영하지 않기로 판단한 지적도 그 판단을 회신에 적는다.
이미 반영돼 있던 지적과 중복 지적은 회신하지 않는다. 중복이면 같은 내용의 스레드 하나에만 회신한다.

## 경로 분기

| 지적이 있는 곳 | 회신 경로 |
|---|---|
| 리뷰 스레드, 인라인 댓글 | `reply-batch`(하나여도 같다). 인라인 댓글의 스레드는 `path`, `line` 으로 찾는다 |
| 리뷰 본문이나 일반 댓글 | `gh pr comment "$PR" --body-file "$BODY"` 로 통합 댓글 하나. 스레드가 있는 지적은 여기에 다시 적지 않는다 |

인라인 댓글이 있는데 `review_threads.ts list` 가 비었으면 앞선 실행이 resolve 한 것일 수 있다. `list-all` 로 확인한다.

## 본문

본문은 파일로 넘긴다.

```
✅ **반영 완료** (커밋: <대응 표의 커밋 해시>)

<무엇을 어떻게 수정했는지 한두 줄>
```

두 지적이 한 커밋에 묶였으면 같은 해시가 두 회신에 들어간다.
해시 칸이 `미반영` 인 지적은 아래 양식을 쓴다. 다음 작업으로 미룬다는 문장으로 쓰지 않는다.

```
🙅 **반영하지 않음**

<사실이 틀린 점, 또는 부딪친 결정 한두 줄>
```

## 등록 전 검사

통합 댓글은 본문 파일에 `node "$SKILL_DIR/scripts/check_reply_body.ts" "$BODY"` 를 돌린다. `reply-batch` 는 같은 검사를 스스로 한다.
의도한 참조인지 사고인지는 자동으로 가릴 수 없으므로 걸린 위치를 사용자에게 보이고 확인받는다.

**회신 본문은 외부에 나가는 글이다.** 등록하기 전에 `content-preview` 스킬을 부른다.
미리 승인받았을 때 생략하는 조건과 dispatch 로 받은 세션의 처리는 그 스킬의 "사용자가 이번 본문의 등록을 미리 승인했을 때" 와 "보는 사람이 없는 세션에서 등록할 때" 를 따른다.

## 스레드 답글

**스레드 답글은 `reply-batch` 로 한 번에 단다.** 따로 부르면 답글마다 리뷰와 알림이 생긴다.

```bash
MAP=""     # JSON 객체 {"THREAD_ID": "본문"} 파일, 또는 줄마다 `THREAD_ID<탭>본문파일` 인 파일
node "$SKILL_DIR/scripts/review_threads.ts" reply-batch --repo "$OWNER/$REPO" --pr "$PR" --dry-run "$MAP"
node "$SKILL_DIR/scripts/review_threads.ts" reply-batch --repo "$OWNER/$REPO" --pr "$PR" "$MAP"
```

`--dry-run` 이 낸 달 답글과 건너뛸 스레드를 보고 넘어간다. 스레드를 함께 닫을 때는 map 을 나눠 따로 돌린다.

- 수정을 반영한 스레드: `--resolve --fix-commit "$FIX_SHA"`. `FIX_SHA` 는 수정이 모두 들어간 40자리 커밋 해시다. 원격 PR head 에 없다고 거절되면 push 와 PR head 를 확인한 뒤 다시 실행한다.
- 고치지 않고 닫는 스레드: 사실이 틀렸거나 다른 결정과 부딪치는 근거를 회신 본문에 적고 `--resolve --no-fix`.

| 종료 코드 | 할 일 |
| --- | --- |
| 1 (GitHub 호출 실패) | map 을 줄이지 않고 같은 명령을 다시 돌린다. 이미 달린 답글은 건너뛴다. 같은 오류가 다시 나면 멈추고 사용자에게 묻는다 |
| 2 (입력 오류) | 아무것도 달지 않았다. map 을 고친다 |
| 3 (확인 필요) | 아무것도 달지 않았다. 표준 오류의 이유를 사용자에게 보이고 아래처럼 확인받는다 |

- 본문에 재트리거 토큰이나 auto-link 가 있다. 사고면 본문을 고치고, 의도한 참조면 `--allow-refs` 를 붙인다.
- 내 pending 리뷰에 총평이나 이번 답글이 아닌 초안 댓글이 있다. 함께 공개해도 되면 `--with-pending` 을 붙이고, 아니면 사용자가 그 초안을 먼저 정리한다.

지시서가 `reply-batch` 를 감싼 명령을 가리키면 그 명령을 쓴다. 그 명령이 `--with-pending`, `--allow-refs` 를 받지 않으면 종료 코드 3 일 때 작업을 맡긴 쪽에 묻는다.

## resolve

반영했거나, 반영하지 않기로 판단하고 그 판단을 회신한 스레드만 닫는다. 이 스레드들은 위의 `--resolve` 로만 닫는다. 아래 `resolve` 는 수정 커밋이 올라갔는지 확인하지 않는다.
회신 없이 아래 `resolve` 로 닫는 것은 둘뿐이다(사용자 결정 2026-12-22). 다른 스레드와 같은 내용이고 그 스레드에 회신한 중복 지적과, 리뷰를 읽기 전에 이미 반영돼 있던 지적이다.

```bash
IDS=""     # 닫을 THREAD_ID 를 공백이나 줄로 이은 값
node "$SKILL_DIR/scripts/review_threads.ts" list "$OWNER" "$REPO" "$PR"
printf '%s\n' "$IDS" | node "$SKILL_DIR/scripts/review_threads.ts" resolve --repo "$OWNER/$REPO" -
node "$SKILL_DIR/scripts/review_threads.ts" list --count "$OWNER" "$REPO" "$PR"
```

`resolve` 의 종료 코드 1 은 일부가 실패한 것이다. 출력에 `resolved=true` 가 없는 ID 만 다시 돌린다.
`list --count` 가 낸 정수가 0 이 아니거나 종료 코드가 1 이면 머지 가능으로 보고하지 않는다.

## 등록한 댓글의 수정

이미 등록한 댓글에서 잘못된 참조를 발견하면 본문을 교체한다.

```bash
COMMENT_ID=""   # 교체할 댓글 id. 인라인 댓글이면 경로가 pulls/comments/$COMMENT_ID 다
gh api --hostname "$(node "$SKILL_DIR/scripts/gh_host.ts" "$OWNER" "$REPO")" \
  "repos/$OWNER/$REPO/issues/comments/$COMMENT_ID" -X PATCH -F body=@"$BODY"
```
