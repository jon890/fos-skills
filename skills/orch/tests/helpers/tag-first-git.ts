// 원격에 브랜치와 이름이 같은 태그가 있을 때의 fetch 를 메모리 git 에 흉내 낸다.
// 메모리 git 은 `git fetch origin <이름>` 을 브랜치로 읽는다. 실제 git 은 태그를 먼저 받고 0 으로 끝나며,
// origin/<이름> 은 그대로 두고 FETCH_HEAD 만 태그로 바꾼다(git 2.43 의 임시 저장소에서 확인했다).
// 태그는 부르는 쪽이 원격에 만들어 둔다. 전체 이름(refs/heads/…)으로 받는 fetch 는 그대로 넘긴다.
import type { TestContext } from "node:test"
import type { MemoryGit } from "../../../../modules/testkit/git-memory.ts"

export function tagFirst(t: TestContext, git: MemoryGit, name: string): void {
  const run = git.run
  t.mock.method(git, "run", function (this: MemoryGit, args: string[], call?: Parameters<MemoryGit["run"]>[1]) {
    const bare = args.includes("fetch") && args.at(-1) === name
    return run.call(this, bare ? [...args.slice(0, -1), `refs/tags/${name}`] : args, call)
  })
}
