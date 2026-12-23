# Conflict 해결

`mergeable: CONFLICTING` 또는 `mergeStateStatus: DIRTY` 일 때만 읽는다.
base 를 가져와 그 저장소의 머지 정책에 맞춰 merge 또는 rebase 한다.

## 사용자에게 확인받는 충돌

아래 둘은 스스로 정하지 않는다. 어느 쪽을 남겨도 상대의 의도를 지우기 때문이다.

- **같은 줄을 양쪽이 다르게 고쳤다.** 같은 시그니처를 양쪽에서 수정한 경우가 여기 해당한다.
- **한쪽이 지우고 한쪽이 고쳤다.**

나머지 충돌은 판단해서 해결한다.

## lockfile

충돌한 lockfile 은 수동으로 머지하지 않는다. base 쪽을 채택한 뒤 그것을 만든 패키지 매니저로 재생성한다.
base 쪽은 merge 중에는 `git checkout --theirs`, rebase 중에는 `git checkout --ours` 다.

## 확인과 커밋

추적 파일 전체에 conflict 마커가 없는지 보고, 그 저장소의 검증 명령으로 빌드를 확인한다.

```bash
git grep -nE "^(<<<<<<< |=======$|>>>>>>> )" -- . ; echo "exit=$?"   # exit 1 이면 마커 0건
```

- 해결 결과는 커밋 전에 충돌 파일마다 한 줄로 요약해 사용자에게 확인받는다.
- 머지나 rebase 커밋은 fix 커밋과 별도로 둔다. 회귀했을 때 따로 revert 할 수 있다.
- base 동기화를 먼저 push 한 뒤 fix 를 진행한다. 새 리뷰 길에서는 push 하지 않고 로컬에 둔 채 리뷰한다. `checkout_pr.ts` 가 푸시하지 않은 커밋을 알렸으면 전체 커밋 목록을 확인받은 뒤 push 한다. push 는 그 명령이 낸 push 명령으로 한다.
