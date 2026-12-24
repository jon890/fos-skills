// store/loop/handover.err 의 형식. 여는 곳은 loop/self-update.ts 다.
// 넘겨받는 새 루프가 loop.json 을 쓰기 전에 낸 stderr 를 그대로 담는 글이다. 넘겨줄 때마다 새로 만든다.
// 새 루프가 뜨지 못하면 옛 루프가 마지막 원인 줄(스택, STALE-BUNDLE 줄, 런타임 경고를 뺀 줄의 앞 200자)을 LOOP-UPDATE-FAIL 알림과 loop.log 에 붙인다.

export const STORED = {
  path: "store/loop/handover.err",
  summary: "번들이 바뀌어 새 루프에 넘겨줄 때 새 루프가 시작하며 낸 stderr 를 받는다.",
  cleanup: "넘겨주기가 끝나면 성공, 실패와 상관없이 옛 루프가 지운다.",
}
