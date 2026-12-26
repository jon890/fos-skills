// orch board 편집 테스트(board-edit*.spec.ts)가 함께 쓰는 준비 도구다. 테스트마다 임시 폴더를 저장소로 만들고 진입점과 스크립트를 이 프로세스에서 부른다.
// 테스트가 늘어 한 파일이 1분을 넘자, 실행기가 묶음을 동시에 돌리도록 파일을 나누며 이 파일로 뺐다.
// 프로세스를 띄우지 않는다(docs/contributing.md 의 "테스트에서 프로세스를 띄우지 않기"). 저장소는 `.git` 폴더 하나이고,
// 진입점과 스크립트가 부르는 git 은 저장소 위치만 답하는 가짜(repo-git.ts)다. 다른 명령은 거절되어 spawned 에 남는다.
// 보드 기본 위치를 찾는 git(modules/work-board/path.ts)도 withGitTop 으로 같은 답을 준다. git 밖으로 읽혀 사용자의 홈 보드를 쓰지 않게 한다.
// 진입점이 설정 참고 파일을 갱신하려 생성기를 띄우지 않도록, orch 루트에 지금 번들의 참고 파일을 미리 둔다(entry-start.ts 의 freshReference).

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { fileURLToPath } from "node:url"
import type { EntryStart } from "../../bin/orch.ts"
import type { RunOptions, RunResult, Runner } from "../../scripts/lib/proc.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { freshReference, startScript } from "./entry-start.ts"
import { inProcess } from "./in-process.ts"
import { repoRunner, repoTop } from "./repo-git.ts"

export const SCRIPTS = fileURLToPath(new URL("../../scripts", import.meta.url))
export let repo: string
export let file: string
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "board-edit-")))
  file = join(repo, ".orch/board.json")
  mkdirSync(join(repo, ".git"))
  freshReference(join(repo, ".orch"))
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

export function save(items: unknown[], target = file) {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify({ items }, null, 1))
}

export function item(extra: Record<string, unknown> = {}) {
  return {
    id: "x",
    status: "doing",
    title: "작업",
    details: [
      { text: "1. 구현", done: true },
      { text: "9) 리뷰", done: false },
      { text: "참고", done: false },
    ],
    ...extra,
  }
}

export function config(board: unknown) {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board } }))
}

export type Ran = { code: number; out: string; err: string; spawned: string[][] }
export type RunnerFake = (argv: string[], opts: RunOptions, refuse: Runner) => RunResult

// 단계 명령이 살아 있는 worker 를 보려고 묻는 워크트리 목록에는 저장소 폴더 하나로 답한다. 테스트의 저장소에는 연결된 워크트리가 없다
const boardRunner: RunnerFake = (argv, opts, refuse) => {
  if (argv.slice(-3).join(" ") !== "worktree list --porcelain") return repoRunner(argv, opts, refuse)
  return { code: 0, stdout: `worktree ${repo}\nHEAD ${"0".repeat(40)}\nbranch refs/heads/main\n\n`, stderr: "", timedOut: false }
}

// 진입점 호출 하나를 이 프로세스에서 돌린다. 실제 Orca 와 Claude 설정, 사용자의 orch 환경 변수가 테스트에 섞이지 않게 한다.
// 진입점을 부르는 줄(call)은 테스트 파일에 둔다. scripts/test-runner/check-subcommand-tests.ts 가 같은 파일 안의 호출만 하위 명령 확인으로 센다
export async function inEntry(call: (start: EntryStart) => Promise<number>, cwd = repo, runner: RunnerFake = boardRunner): Promise<Ran> {
  const result = await inProcess(
    () =>
      withGitTop(
        (dir) => repoTop(dir) ?? "",
        () => call(startScript),
      ),
    {
      cwd,
      runner,
      env: {
        ORCH_SCRIPTS_DIR: SCRIPTS,
        ORCA: join(repo, "no-orca"),
        CLAUDE_CONFIG_DIR: join(repo, "no-profile"),
        HOME: join(repo, "no-home"),
        ORCH_DIR: undefined,
        ORCH_CONTEXT: undefined,
        ORCH_OUTPUT: undefined,
        ORCH_ENTRY_HOP: undefined,
      },
    },
  )
  return { code: result.code, out: result.stdout, err: result.stderr, spawned: result.spawned }
}
