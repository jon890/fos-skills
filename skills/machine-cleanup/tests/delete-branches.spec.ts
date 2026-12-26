// delete_branches 의 명령 경계 테스트. 임시 저장소의 브랜치만 지우고 실제 저장소는 건드리지 않는다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { describe, test } from "node:test"
import { memoryGit, Repo, Sandbox, write } from "./helpers.ts"
import type { BuiltinReply } from "./host.ts"

const BASE = "origin/main"
const D = "삭제 후보(-d)"
const PRM = "PR 머지됨(-D)"

function setup() {
  const box = new Sandbox()
  const repo = new Repo(join(box.root, "repo"))
  const a = repo.commit("A")
  // feature 는 A 위의 B 이고 origin/main 에만 포함된다. 로컬 main 은 A 라서 -d 가 거절된다
  repo.git("checkout", "-q", "-b", "feature")
  const b = repo.commit("B")
  repo.git("update-ref", "refs/remotes/origin/main", b)
  repo.git("checkout", "-q", "main")
  // merged 는 A 에 있어 -d 가 통과한다
  repo.git("branch", "merged", a)
  const br = (name: string, tip: string, cls: string, extra: object = {}) => ({ name, tip, class: cls, pr_state: null, ...extra })
  const survey = (branches: object[], base = BASE) => write(join(box.root, "survey.json"), JSON.stringify([{ repo: repo.dir, base, branches }]))
  const run = (branches: object[], args: string[] = []) => box.run("delete_branches", [survey(branches), ...args])
  const row = (status: string, name: string, detail: string) => `[${status}] ${repo.dir}  ${name}  ${detail}`.trimEnd()
  return { box, repo, a, b, br, survey, run, row }
}

describe("dry-run", () => {
  test("아무것도 바꾸지 않고 삭제 예정만 보인다", () => {
    const { repo, a, b, br, run, row } = setup()
    const done = run([br("merged", a, D), br("feature", b, PRM)], ["--only", "merged", "pr-merged"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(
      done.stdout,
      `## dry-run (변경 없음, 실제 삭제는 --apply)\n${row("삭제 예정", "merged", "-d")}\n${row("삭제 예정", "feature", "-D (PR 머지됨, tip 일치)")}\n\n## 합계\n   2  삭제 예정\n`,
    )
    assert.ok(repo.has("merged") && repo.has("feature"))
  })

  test("-d 가 거절될 브랜치는 이유를 함께 보인다", () => {
    const { a, b, br, run, row } = setup()
    const ok = run([br("feature", b, D)])
    assert.ok(ok.stdout.includes(`${row("삭제 예정", "feature", "-d")}\n`))
    const mismatch = run([br("feature", a, D)])
    assert.ok(mismatch.stdout.includes(`${row("유지", "feature", `tip 불일치(조사 ${a.slice(0, 8)}, 지금 ${b.slice(0, 8)})`)}\n`))
  })

  test("기준에 포함되지 않으면 거절되면 유지라고 보인다", () => {
    const { repo, a, b, br, run, row } = setup()
    repo.git("update-ref", "refs/remotes/origin/main", a)
    const done = run([br("feature", b, D)])
    assert.ok(done.stdout.includes(`${row("삭제 예정", "feature", "-d (거절되면 유지: origin/main 에 포함되지 않음)")}\n`))
  })
})

describe("--branch", () => {
  test("지정한 저장소와 이름의 브랜치만 처리하고 조사에 없는 쌍은 유지로 알린다", () => {
    const { repo, a, b, br, run, row } = setup()
    repo.git("branch", "other", a)
    const branches = [br("merged", a, D), br("other", a, D), br("feature", b, D)]
    const dry = run(branches, ["--branch", `${repo.dir}:merged`, "--branch", `${repo.dir}:ghost`])
    assert.equal(dry.code, 0, dry.stderr)
    assert.equal(
      dry.stdout,
      `## dry-run (변경 없음, 실제 삭제는 --apply)\n${row("삭제 예정", "merged", "-d")}\n${row("유지", "ghost", "조사 JSON 에 없다(후보가 아니거나 다른 워크트리가 체크아웃 중이다)")}\n\n## 합계\n   1  삭제 예정\n   1  유지\n`,
    )
    const done = run(branches, ["--apply", "--branch", `${repo.dir}:merged`])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(!repo.has("merged"), "지정한 브랜치는 지운다")
    assert.ok(repo.has("other") && repo.has("feature"), "지정하지 않은 후보는 남는다")
  })

  test("다른 저장소에 같은 이름의 후보가 있어도 지정하지 않은 저장소는 건드리지 않는다", () => {
    const { box, repo, a, br } = setup()
    const second = new Repo(join(box.root, "repo2"))
    const a2 = second.commit("A")
    second.git("branch", "merged", a2)
    const file = write(
      join(box.root, "two.json"),
      JSON.stringify([
        { repo: repo.dir, base: BASE, branches: [br("merged", a, D)] },
        { repo: second.dir, base: "main", branches: [br("merged", a2, D)] },
      ]),
    )
    const done = box.run("delete_branches", [file, "--apply", "--branch", `${repo.dir}:merged`])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(!repo.has("merged"), "지정한 저장소의 브랜치는 지운다")
    assert.ok(second.has("merged"), "이름이 같아도 지정하지 않은 저장소의 브랜치는 남는다")
  })

  test("REPO:NAME 꼴이 아니면 2 이고 아무것도 지우지 않는다", () => {
    const { repo, a, br, run } = setup()
    for (const value of ["merged", `${repo.dir}:`, ":merged"]) {
      const done = run([br("merged", a, D)], ["--apply", "--branch", value])
      assert.equal(done.code, 2, `${value}: ${done.stderr}`)
      assert.ok(done.stderr.includes("REPO:NAME 꼴이다"), done.stderr)
      assert.ok(repo.has("merged"))
    }
  })

  test("--branch 가 없으면 모든 후보를 처리한다", () => {
    const { repo, a, br, run } = setup()
    repo.git("branch", "other", a)
    const done = run([br("merged", a, D), br("other", a, D)], ["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(!repo.has("merged") && !repo.has("other"))
  })
})

describe("--apply", () => {
  test("조사 뒤 끝 커밋이 바뀐 삭제 후보는 -d 가 통과할 브랜치여도 지우지 않는다", () => {
    const { repo, a, b, br, run, row } = setup()
    const done = run([br("merged", b, D)], ["--apply"])
    assert.equal(done.code, 0)
    assert.ok(done.stdout.includes(`${row("유지", "merged", `tip 불일치(조사 ${b.slice(0, 8)}, 지금 ${a.slice(0, 8)})`)}\n`))
    assert.ok(repo.has("merged"))
  })

  test("삭제 후보는 git branch -d 로 지운다", () => {
    const { repo, a, br, run, row } = setup()
    const done = run([br("merged", a, D)], ["--apply"])
    assert.equal(done.code, 0)
    assert.equal(done.stdout, `## 실행\n${row("삭제", "merged", "-d")}\n\n## 합계\n   1  삭제\n`)
    assert.ok(!repo.has("merged"))
  })

  test("-d 가 거절돼도 tip 이 같고 기준에 포함되면 -D 로 지운다", () => {
    const { repo, b, br, run, row } = setup()
    const done = run([br("feature", b, D)], ["--apply"])
    assert.ok(done.stdout.includes(`${row("삭제", "feature", "-d 거절 뒤 -D (tip 일치, base 에 포함)")}\n`))
    assert.ok(!repo.has("feature"))
  })

  test("tip 이 다르면 -d 를 부르기 전에 유지한다", () => {
    const { repo, a, b, br, run, row } = setup()
    const done = run([br("feature", a, D)], ["--apply"])
    assert.ok(done.stdout.includes(`${row("유지", "feature", `tip 불일치(조사 ${a.slice(0, 8)}, 지금 ${b.slice(0, 8)})`)}`))
    assert.ok(repo.has("feature"))
    assert.equal(done.code, 0)
  })

  test("-d 가 거절되고 기준에 포함되지 않으면 유지한다", () => {
    const { repo, a, b, br, run, row } = setup()
    repo.git("update-ref", "refs/remotes/origin/main", a)
    const done = run([br("feature", b, D)], ["--apply"])
    assert.ok(done.stdout.includes(`${row("유지", "feature", "-d 거절, origin/main 에 포함되지 않음")}\n`))
    assert.ok(repo.has("feature"))
  })

  test("PR 머지됨은 tip 이 같을 때만 -D 로 지운다", () => {
    const { repo, a, b, br, run, row } = setup()
    const keep = run([br("feature", a, PRM)], ["--only", "pr-merged", "--apply"])
    assert.ok(keep.stdout.includes(`${row("유지", "feature", `tip 불일치(조사 ${a.slice(0, 8)}, 지금 ${b.slice(0, 8)})`)}\n`))
    assert.ok(repo.has("feature"))
    const gone = run([br("feature", b, PRM)], ["--only", "pr-merged", "--apply"])
    assert.ok(gone.stdout.includes(`${row("삭제", "feature", "-D")}\n`))
    assert.ok(!repo.has("feature"))
  })

  test("고르지 않은 분류와 gh 확인 실패와 PR 확인 필요는 건드리지 않는다", () => {
    const { repo, b, br, run, row } = setup()
    const done = run([br("feature", b, PRM), br("feature", b, D, { pr_state: "error" }), br("feature", b, "PR 확인 필요(-D)"), br("feature", b, "유지")], ["--apply"])
    assert.equal(
      done.stdout,
      `## 실행\n${row("건드리지 않음", "feature", "분류 PR 머지됨(-D)")}\n${row("건드리지 않음", "feature", "gh 확인 실패")}\n${row("건드리지 않음", "feature", "분류 PR 확인 필요(-D)")}\n${row("건드리지 않음", "feature", "분류 유지")}\n\n## 합계\n   4  건드리지 않음\n`,
    )
    assert.ok(repo.has("feature"))
  })

  test("체크아웃된 브랜치는 실패하고 git 의 오류 문장을 보이며 종료 코드 1 이다", () => {
    const { repo, a, br, run } = setup()
    const dry = run([br("main", a, D)])
    assert.equal(dry.code, 0)
    const done = run([br("main", a, D)], ["--apply"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /^\[실패\] .+  main  .+\n/m)
    assert.ok(done.stdout.includes("\n## 합계\n   1  실패\n"))
    assert.ok(repo.has("main"))
  })

  test("PR 머지됨을 -D 로 지우지 못하면 삭제가 아니라 실패로 알린다", () => {
    const { repo, a, br, run } = setup()
    const done = run([br("main", a, PRM)], ["--only", "pr-merged", "--apply"])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /^\[실패\] .+  main  .+\n/m)
    assert.ok(repo.has("main"))
  })

  // `git branch <옵션>` 한 번만 대신 답하고 나머지는 메모리 git 으로 보낸다
  const refuseBranch = (box: Sandbox, answers: Record<string, () => { code: number; stderr: string }>) =>
    box.builtin("git", ({ args, cwd, env }) => {
      const at = args.indexOf("branch")
      return at >= 0 && args[at + 1] in answers ? answers[args[at + 1]]() : memoryGit.run(args, { cwd, env })
    })

  test("-d 가 머지 여부가 아닌 까닭으로 실패하면 -D 로 넘어가지 않는다", () => {
    const { box, repo, b, br, run, row } = setup()
    refuseBranch(box, { "-d": () => ({ code: 1, stderr: "error: cannot lock ref\n" }) })
    const done = run([br("feature", b, D)], ["--apply"])
    assert.equal(done.code, 1)
    assert.ok(done.stdout.includes(`${row("실패", "feature", "error: cannot lock ref")}\n`), done.stdout)
    assert.ok(repo.has("feature"))
  })

  test("-d 가 거절되는 사이 끝 커밋이 바뀌었으면 -D 로 지우지 않는다", () => {
    const { box, repo, a, b, br, run, row } = setup()
    refuseBranch(box, {
      "-d": () => {
        // 옮겨 간 끝 커밋도 기준에 포함돼 있다
        repo.git("update-ref", "refs/heads/feature", a)
        return { code: 1, stderr: "error: the branch 'feature' is not fully merged\n" }
      },
    })
    const done = run([br("feature", b, D)], ["--apply"])
    assert.ok(done.stdout.includes(`${row("유지", "feature", `-d 거절, tip 불일치(조사 ${b.slice(0, 8)}, 지금 ${a.slice(0, 8)})`)}\n`), done.stdout)
    assert.ok(repo.has("feature"))
  })

  test("같은 이름의 태그가 조사 때 커밋을 가리켜도 끝 커밋이 바뀐 브랜치는 지우지 않는다", () => {
    const { box, repo, a, b, br, run, row } = setup()
    // git 은 짧은 이름을 브랜치보다 태그로 먼저 읽는다
    repo.git("update-ref", "refs/tags/merged", b)
    repo.git("update-ref", "refs/tags/feature", a)
    const moved = run([br("merged", b, D), br("feature", a, PRM)], ["--only", "merged", "pr-merged", "--apply"])
    assert.ok(moved.stdout.includes(`${row("유지", "merged", `tip 불일치(조사 ${b.slice(0, 8)}, 지금 ${a.slice(0, 8)})`)}\n`), moved.stdout)
    assert.ok(moved.stdout.includes(`${row("유지", "feature", `tip 불일치(조사 ${a.slice(0, 8)}, 지금 ${b.slice(0, 8)})`)}\n`), moved.stdout)
    assert.ok(repo.has("merged") && repo.has("feature"))

    // -d 가 거절되는 사이에 옮겨 간 브랜치도 같다
    repo.git("update-ref", "refs/tags/feature", b)
    refuseBranch(box, {
      "-d": () => {
        repo.git("update-ref", "refs/heads/feature", a)
        return { code: 1, stderr: "error: the branch 'feature' is not fully merged\n" }
      },
    })
    const late = run([br("feature", b, D)], ["--apply"])
    assert.ok(late.stdout.includes("[유지]"), late.stdout)
    assert.ok(repo.has("feature"))
  })

  test("같은 이름의 태그가 기준에 포함돼도 브랜치가 포함되지 않았으면 -D 로 지우지 않는다", () => {
    const { repo, a, b, br, run } = setup()
    repo.git("update-ref", "refs/remotes/origin/main", a)
    repo.git("update-ref", "refs/tags/feature", a)
    const done = run([br("feature", b, D)], ["--apply"])
    assert.ok(done.stdout.includes("[유지]"), done.stdout)
    assert.ok(repo.has("feature"))
  })

  test("-d 가 거절된 뒤 기준 브랜치를 읽지 못하면 포함된 것으로 보지 않고 남긴다", () => {
    const { repo, b, br, run } = setup()
    // 조사 뒤 원격의 기준 브랜치 이름이 바뀌어 추적 참조가 사라졌다
    repo.git("update-ref", "-d", "refs/remotes/origin/main")
    const done = run([br("feature", b, D)], ["--apply"])
    assert.ok(done.stdout.includes("[유지]"), done.stdout)
    assert.ok(repo.has("feature"))
  })

  test("-d 가 거절된 뒤 -D 도 실패하면 삭제가 아니라 실패로 알린다", () => {
    const { box, repo, b, br, run, row } = setup()
    refuseBranch(box, {
      "-d": () => ({ code: 1, stderr: "error: the branch 'feature' is not fully merged\n" }),
      "-D": () => ({ code: 1, stderr: "error: cannot lock ref\n" }),
    })
    const done = run([br("feature", b, D)], ["--apply"])
    assert.equal(done.code, 1)
    assert.ok(done.stdout.includes(`${row("실패", "feature", "error: cannot lock ref")}\n`), done.stdout)
    assert.ok(repo.has("feature"))
  })

  test("없는 브랜치는 모드와 분류와 무관하게 유지다", () => {
    const { a, br, run, row } = setup()
    for (const [cls, only] of [
      [D, "merged"],
      [PRM, "pr-merged"],
    ]) {
      for (const args of [[], ["--apply"]]) {
        const done = run([br("gone", a, cls)], ["--only", only, ...args])
        assert.ok(done.stdout.includes(`${row("유지", "gone", "브랜치가 없다")}\n`), done.stdout)
      }
    }
  })

  // 고른 git 호출만 대신 답하고 나머지는 메모리 git 으로 보낸다
  const answerGit = (box: Sandbox, command: string, reply: BuiltinReply) => box.builtin("git", ({ args, cwd, env }) => (args.includes(command) ? reply : memoryGit.run(args, { cwd, env })))
  const UNKNOWN = "브랜치가 있는지 확인하지 못함: "

  test("git 이 답하지 못하면 브랜치가 없다고 하지 않고, 지우지 않으며 1 로 끝난다", () => {
    for (const [reply, reason] of [
      [{ timeout: true }, "timed out after 60 seconds"],
      [{ code: 128, stderr: "fatal: detected dubious ownership in repository\nTo add an exception\n" }, "fatal: detected dubious ownership in repository"],
      [{ code: 128 }, "git 종료 코드 128"],
    ] as const) {
      for (const [cls, only] of [
        [D, "merged"],
        [PRM, "pr-merged"],
      ]) {
        for (const args of [[], ["--apply"]]) {
          const { box, repo, a, br, run } = setup()
          answerGit(box, "rev-parse", reply)
          const done = run([br("merged", a, cls)], ["--only", only, ...args])
          assert.ok(done.stdout.includes(UNKNOWN) && done.stdout.includes(`${reason}\n`) && !done.stdout.includes("브랜치가 없다"), done.stdout)
          assert.ok(done.stdout.includes("[유지]") && done.stdout.endsWith("\n## 합계\n   1  유지\n"), done.stdout)
          assert.equal(done.code, 1)
          assert.ok(repo.has("merged"))
        }
      }
    }
  })

  test("참조 파일을 읽지 못한 브랜치는 없다고 하지 않는다", () => {
    const { box, a, br, run, row } = setup()
    // 실제 git 은 참조 파일을 읽지 못해도 rev-parse --verify --quiet 가 없는 브랜치처럼 1 로 끝난다(git 2.43 에서 확인)
    answerGit(box, "show-ref", { code: 1, stderr: "error: failed to look up reference: Permission denied\n" })
    const done = run([br("gone", a, D)], ["--apply"])
    assert.ok(done.stdout.includes(`${row("유지", "gone", `${UNKNOWN}error: failed to look up reference: Permission denied`)}\n`), done.stdout)
    assert.equal(done.code, 1)
  })

  test("브랜치가 정말 없으면 git 의 버전과 무관하게 없다고 알리고 0 으로 끝난다", () => {
    // show-ref --exists 는 git 2.43 부터 있고, 그 앞 버전은 모르는 옵션이라 129 다
    for (const code of [2, 129]) {
      const { box, a, br, run, row } = setup()
      answerGit(box, "show-ref", { code, stderr: "error: reference does not exist\n" })
      const done = run([br("gone", a, D)], ["--apply"])
      assert.ok(done.stdout.includes(`${row("유지", "gone", "브랜치가 없다")}\n`), done.stdout)
      assert.equal(done.code, 0)
    }
  })

  test("기준 브랜치에 포함됐는지 읽지 못하면 포함되지 않았다고 하지 않고 1 로 끝난다", () => {
    const why = "origin/main 에 포함됐는지 확인하지 못함: "
    for (const args of [[], ["--apply"]]) {
      // 조사 뒤 기준 브랜치의 추적 참조가 사라졌다
      const s = setup()
      s.repo.git("update-ref", "-d", "refs/remotes/origin/main")
      const lost = s.run([s.br("feature", s.b, D)], args)
      assert.ok(lost.stdout.includes(`${why}fatal: Not a valid object name origin/main`) && !lost.stdout.includes("포함되지 않음"), lost.stdout)
      assert.equal(lost.code, 1)
      assert.ok(s.repo.has("feature"))

      const t = setup()
      answerGit(t.box, "merge-base", { timeout: true })
      const late = t.run([t.br("feature", t.b, D)], args)
      assert.ok(late.stdout.includes(why) && late.stdout.includes("timed out"), late.stdout)
      assert.equal(late.code, 1)
      assert.ok(t.repo.has("feature"))
    }
  })

  test("확인하지 못한 브랜치가 있어도 나머지는 계속 지운다", () => {
    const { box, repo, a, br, run } = setup()
    box.builtin("git", ({ args, cwd, env }) => (args.includes("refs/heads/feature") ? { timeout: true } : memoryGit.run(args, { cwd, env })))
    const done = run([br("feature", a, D), br("merged", a, D)], ["--apply"])
    assert.equal(done.code, 1)
    assert.ok(done.stdout.endsWith("\n## 합계\n   1  삭제\n   1  유지\n"), done.stdout)
    assert.ok(repo.has("feature") && !repo.has("merged"))
  })

  test("tip 이 없으면 유지다", () => {
    const { run, row } = setup()
    const done = run([{ name: "merged", class: D }], ["--apply"])
    assert.ok(done.stdout.includes(`${row("유지", "merged", "조사 JSON 에 tip 이 없다")}\n`))
  })

  test("합계는 상태 이름순이고 실패가 있어도 나머지는 계속한다", () => {
    const { repo, a, b, br, run } = setup()
    const done = run([br("main", a, D), br("merged", a, D), br("feature", b, D)], ["--apply"])
    assert.equal(done.code, 1)
    assert.ok(done.stdout.endsWith("\n## 합계\n   2  삭제\n   1  실패\n"), done.stdout)
    assert.ok(!repo.has("merged") && !repo.has("feature"))
  })
})

describe("옵션과 입력", () => {
  test("--only 는 거듭 주면 마지막 값이고 여러 값을 받는다", () => {
    const { a, b, br, run, row } = setup()
    const both = run([br("merged", a, D), br("feature", b, PRM)], ["--only", "merged", "pr-merged"])
    assert.ok(both.stdout.includes("삭제 예정"))
    const last = run([br("merged", a, D), br("feature", b, PRM)], ["--only", "merged", "--only", "pr-merged"])
    assert.ok(last.stdout.includes(`${row("건드리지 않음", "merged", "분류 삭제 후보(-d)")}\n`))
    assert.ok(last.stdout.includes(`${row("삭제 예정", "feature", "-D (PR 머지됨, tip 일치)")}\n`))
  })

  test("--only 에 모르는 값이면 사용법 오류 2 다", () => {
    const { run, a, br } = setup()
    const done = run([br("merged", a, D)], ["--only", "merged", "zzz"])
    assert.equal(done.code, 2)
    assert.ok(done.stderr.includes("argument --only: invalid choice: 'zzz' (choose from 'merged', 'pr-merged')"), done.stderr)
    assert.equal(run([br("merged", a, D)], ["--only"]).code, 2)
  })

  test("--only 의 값 목록은 위치 인자 앞에서 옵션처럼 먹는다", () => {
    const { box, survey, a, br } = setup()
    const file = survey([br("merged", a, D)])
    assert.equal(box.run("delete_branches", ["--only", "merged", file]).code, 2)
    assert.equal(box.run("delete_branches", ["--only", "merged", "--", file]).code, 0)
    assert.equal(box.run("delete_branches", ["--apply", file]).code, 0)
  })

  test("--apply 는 접두로 줄여 쓸 수 있고 값을 주면 사용법 오류다", () => {
    const { repo, a, br, run } = setup()
    assert.equal(run([br("merged", a, D)], ["--app"]).code, 0)
    assert.ok(!repo.has("merged"))
    assert.equal(run([br("merged", a, D)], ["--apply=1"]).code, 2)
    assert.equal(run([br("merged", a, D)], ["--a"]).code, 0)
  })

  test("조사 JSON 은 - 로 표준 입력에서도 읽는다", () => {
    const { box, repo, a, br } = setup()
    const input = JSON.stringify([{ repo: repo.dir, base: BASE, branches: [br("merged", a, D)] }])
    const done = box.run("delete_branches", ["-", "--apply"], { input })
    assert.equal(done.code, 0)
    assert.ok(!repo.has("merged"))
  })

  test("입력을 읽을 수 없거나 형식이 다르면 2 다", () => {
    const { box } = setup()
    const missing = box.run("delete_branches", [join(box.root, "none.json")])
    assert.equal(missing.code, 2)
    assert.ok(missing.stderr.startsWith("입력을 읽을 수 없다: "))
    for (const body of ['[{"repo": "x"}]', "{}", "not json"]) {
      const done = box.run("delete_branches", [write(join(box.root, "o.json"), body)])
      assert.equal(done.code, 2, body)
      assert.equal(done.stdout, "")
    }
    assert.equal(box.run("delete_branches", []).code, 2)
  })

  test("저장소가 없어도 git 실패를 상태로 보이고 계속한다", () => {
    const { box, a, br } = setup()
    const file = write(join(box.root, "o.json"), JSON.stringify([{ repo: join(box.root, "nowhere"), base: BASE, branches: [br("merged", a, D)] }]))
    const done = box.run("delete_branches", [file, "--apply"])
    assert.ok(done.stdout.includes("  merged  브랜치가 있는지 확인하지 못함: fatal: cannot change to "), done.stdout)
    assert.equal(done.code, 1)
  })
})

describe("형식이 틀린 입력", () => {
  test("저장소나 브랜치 하나의 값만 꼴이 틀려도 앞의 후보까지 지우지 않는다", () => {
    const { box, repo, a, br } = setup()
    const good = { repo: repo.dir, base: BASE, branches: [br("merged", a, D)] }
    const bad: unknown[] = [
      null,
      1,
      { base: BASE, branches: [] },
      { repo: repo.dir, branches: [] },
      { repo: repo.dir, base: BASE },
      { ...good, repo: 1 },
      { ...good, base: 1 },
      { ...good, branches: "" },
      ...[null, 1, { tip: a, class: D }, { ...br("other", a, D), tip: 1 }].map((branch) => ({ ...good, branches: [branch] })),
    ]
    for (const entry of bad) {
      const done = box.run("delete_branches", [write(join(box.root, "bad.json"), JSON.stringify([good, entry])), "--apply"])
      assert.equal(done.code, 2, `${JSON.stringify(entry)}: ${done.stdout}`)
      assert.ok(repo.has("merged"), JSON.stringify(entry))
    }
  })

  test("tip 이 null 인 브랜치가 있어도 다른 후보는 지운다", () => {
    const { repo, a, br, run, row } = setup()
    const done = run([{ ...br("feature", a, D), tip: null }, br("merged", a, D)], ["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes(`${row("유지", "feature", "조사 JSON 에 tip 이 없다")}\n`), done.stdout)
    assert.ok(repo.has("feature") && !repo.has("merged"))
  })

  test("branches 가 목록이 아니면 아무것도 지우지 않고 실패로 끝난다", () => {
    const { box, repo } = setup()
    const file = write(join(box.root, "bad.json"), JSON.stringify([{ repo: repo.dir, base: BASE, branches: "merged" }]))
    const done = box.run("delete_branches", [file, "--apply"])
    assert.notEqual(done.code, 0)
    assert.ok(repo.has("merged"))
  })
})
