// plan_number 가 이력을 빠뜨리지 않는지 본다. cwd, tasks 경로의 꼴, 병합 커밋, 이력 조회 실패를 실제로 넣는다.

import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { memoryCommand, PLAN_NUMBER, Repo } from "../tests/helpers.ts"
import type { Command } from "../tests/inproc.ts"

const gh: Command = () => ({ status: 0, stdout: "" })

function committed(): Repo {
  const repo = new Repo("plan-number-", true)
  repo.file("tasks/plan7-a/index.json", "{}")
  repo.git("add", "-A")
  repo.git("commit", "--quiet", "-m", "plan7")
  return repo
}

const last = (text: string) => text.trimEnd().split("\n").at(-1)

test("저장소의 하위 폴더에서 불러도 루트의 tasks 를 센다", () => {
  const repo = committed()
  mkdirSync(join(repo.root, "src/app"), { recursive: true })
  // Repo.run 은 루트에서 부르므로 cwd 만 하위 폴더인 같은 저장소로 부른다
  const nested = Object.assign(Object.create(repo) as Repo, { root: join(repo.root, "src/app") })
  const done = nested.run(PLAN_NUMBER, [], { commands: { gh } })
  assert.deepEqual([done.code, last(done.stdout)], [0, "다음 번호: 8"], done.stdout + done.stderr)
})

test("같은 폴더를 가리키는 tasks 경로는 꼴이 달라도 같은 번호를 낸다", () => {
  const repo = committed()
  for (const dir of ["./tasks", "tasks//", "tasks/.", "x/../tasks"]) {
    const done = repo.run(PLAN_NUMBER, ["--tasks-dir", dir], { commands: { gh } })
    assert.deepEqual([done.code, last(done.stdout)], [0, "다음 번호: 8"], `${dir}: ${done.stdout}${done.stderr}`)
  }
})

test("저장소 루트 기준이 아닌 tasks 경로는 1번을 내지 않고 인자 오류로 끝난다", () => {
  const repo = committed()
  for (const dir of [join(repo.root, "tasks").replace(/[^A-Za-z0-9_./-]/g, ""), "../tasks", ".", "tasks/.."]) {
    const done = repo.run(PLAN_NUMBER, ["--tasks-dir", dir], { commands: { gh } })
    assert.equal(done.code, 2, `${dir}: ${done.stdout}`)
    assert.match(done.stderr, /저장소 루트 기준/)
  }
})

test("병합 커밋에서만 더한 계획도 센다", () => {
  const repo = committed()
  // 실제 git 은 병합 커밋의 이름을 --diff-merges 를 줄 때만 낸다. 메모리 가짜는 이 옵션의 출력을 만들지 않아 git 의 출력을 옮겨 적었다
  const git: Command = (args, call) => {
    if (!args.includes("log")) return memoryCommand(args, call)
    const merge = args.includes("--diff-merges=first-parent") ? "\nA\ttasks/plan9-b/index.json\n" : ""
    return { status: 0, stdout: `\x01refs/heads/main\n${merge}\x01refs/heads/main\n\nA\ttasks/plan7-a/index.json\n` }
  }
  const done = repo.run(PLAN_NUMBER, [], { commands: { gh, git } })
  assert.deepEqual([done.code, last(done.stdout)], [0, "다음 번호: 10"], done.stdout)
})

test("이력을 읽지 못하면 1번을 내지 않고 실패한다", () => {
  const repo = committed()
  const git: Command = (args, call) => (args.includes("log") ? { status: 128, stdout: "", stderr: "fatal: bad object\n" } : memoryCommand(args, call))
  const done = repo.run(PLAN_NUMBER, [], { commands: { gh, git } })
  assert.equal(done.code, 2, done.stdout)
  assert.match(done.stderr, /git log 가 실패했다.*bad object/s)
})
