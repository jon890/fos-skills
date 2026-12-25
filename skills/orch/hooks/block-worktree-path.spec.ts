// orch 저장소의 git worktree add, move 가 자리 밖이면 거부하는지 본다.
// 원본 개인 훅의 입력 사례를 옮겼고, .orch 가 없는 저장소는 거부하지 않는 경우를 더했다.
// hook 의 main 을 이 프로세스에서 부르고 stdin 대신 입력 글을 넘긴다. 워크트리와 git 프로세스는 만들지 않는다.

import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { after, describe, test } from "node:test"
import { inProcess } from "../tests/helpers/in-process.ts"
import { linkedWorktree, repoRunner } from "../tests/helpers/repo-git.ts"
import { main as gitAfterCd } from "./block-git-after-cd.ts"
import { main } from "./block-worktree-path.ts"
import { BASH_RULES } from "./lib/bash-rules.ts"
import { rootFinder } from "./lib/worktree-path.ts"

type Decision = { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } }

describe("block-worktree-path", () => {
  const trash: string[] = []
  after(() => {
    for (const dir of trash) rmSync(dir, { recursive: true, force: true })
  })

  function makeRepo(orch: boolean): string {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "hook-guard-")))
    trash.push(repo)
    mkdirSync(join(repo, ".git"))
    if (orch) mkdirSync(join(repo, ".orch"))
    return repo
  }

  const slot = (repo: string, leaf = "probe") => join(repo, "worktrees", basename(repo), leaf)

  async function invoke(text: string, repo: string, env?: Record<string, string | undefined>) {
    return inProcess(() => main(() => text), { cwd: repo, env: { ORCH_DIR: undefined, ...env }, runner: repoRunner })
  }

  async function outcome(payload: unknown, repo: string, env?: Record<string, string | undefined>): Promise<Decision | null> {
    const r = await invoke(JSON.stringify(payload), repo, env)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr, "")
    assert.deepEqual(r.spawned, [], `예상 밖 프로세스: ${r.spawned.map((argv) => argv.join(" ")).join("\n")}`)
    if (!r.stdout.trim()) return null
    return JSON.parse(r.stdout) as Decision
  }

  function denied(output: Decision | null): boolean {
    return output?.hookSpecificOutput.permissionDecision === "deny"
  }

  test("worktree 가 없는 명령은 출력을 내지 않는다", async () => {
    const repo = makeRepo(true)
    assert.equal(await outcome({ tool_input: JSON.stringify({ cmd: "pwd" }) }, repo), null)
  })

  test("command 와 cmd, JSON 문자열과 객체에서 허용 경로는 통과하고 자리 밖은 거부한다", async () => {
    const repo = makeRepo(true)
    const allowed = slot(repo)
    for (const key of ["command", "cmd"] as const) {
      for (const serialized of [false, true]) {
        for (const ok of [false, true]) {
          const target = ok ? allowed : ".claude/worktrees/probe"
          let toolInput: unknown = { [key]: `git worktree add ${target}` }
          if (serialized) toolInput = JSON.stringify(toolInput)
          const output = await outcome({ cwd: repo, tool_input: toolInput }, repo)
          assert.equal(denied(output), !ok, `${key} serialized=${serialized} allowed=${ok}`)
        }
      }
    }
  })

  test("JSON 이 아닌 셸 문자열도 자리 밖이면 거부한다", async () => {
    const repo = makeRepo(true)
    const output = await outcome({ cwd: repo, tool_input: "git worktree add .claude/worktrees/probe" }, repo)
    assert.equal(denied(output), true)
  })

  test("명령으로 읽을 수 없는 입력은 통과한다", async () => {
    const repo = makeRepo(true)
    const payloads = [
      null,
      [],
      42,
      "text",
      {},
      { tool_input: [] },
      { tool_input: 42 },
      { tool_input: "[]" },
      { tool_input: { command: 42 } },
      { tool_input: { command: "git worktree add x" }, cwd: [] },
    ]
    for (const payload of payloads) assert.equal(await outcome(payload, repo), null, JSON.stringify(payload))
  })

  test("같은 명령에서 대입한 변수로 만든 허용 경로는 통과한다", async () => {
    const repo = makeRepo(true)
    const parent = dirname(slot(repo))
    assert.equal(await outcome({ cwd: repo, tool_input: { command: `D=${parent}; git worktree add $D/probe` } }, repo), null)
  })

  test("괄호, 제어문, 대입 뒤의 worktree add 도 자리 밖이면 거부한다", async () => {
    const repo = makeRepo(true)
    const run = (command: string) => outcome({ cwd: repo, tool_input: { command } }, repo)
    for (const lead of ["(@)", "( @ )", "{ @; }", "! @", "if ! @; then echo no; fi", "for n in 1; do @; done", "out=$(@)", "time @", "A=$(pwd) @", "A=$(pwd)/z @"]) {
      assert.equal(denied(await run(lead.replace("@", () => "git worktree add ../x"))), true, lead)
      assert.equal(await run(lead.replace("@", () => `git worktree add ${slot(repo)}`)), null, lead)
    }
    assert.equal(denied(await run("/usr/bin/git worktree add ../x")), true)
    assert.equal(await run('echo "(git worktree add ../x)"'), null)
  })

  test("괄호 안의 cd 는 괄호 안에서만 따라가고, 인자의 명령 치환은 폴더를 되돌리지 않는다", async () => {
    const repo = makeRepo(true)
    const plain = makeRepo(false)
    const run = (command: string, cwd: string) => outcome({ cwd, tool_input: { command } }, repo)
    assert.equal(denied(await run(`(cd ${repo} && git worktree add ../x)`, plain)), true)
    assert.equal(denied(await run(`cd -- ${repo} && git worktree add ../x`, plain)), true)
    assert.equal(denied(await run(`cd -P ${repo} && git worktree add ../x`, plain)), true)
    assert.equal(await run(`(cd ${repo} && ls); git worktree add ../x`, plain), null)
    assert.equal(denied(await run(`(cd ${plain} && ls); git worktree add ../x`, repo)), true)
    assert.equal(await run(`cd ${plain}; echo $(ls | head -1); git worktree add ../x`, repo), null)
  })

  test("실행되지 않았거나 파이프 안에서만 돈 cd 는 원래 폴더로도 판정한다", async () => {
    const repo = makeRepo(true)
    const plain = makeRepo(false)
    for (const lead of [
      `if [ -d sub ]; then cd ${plain}; fi`,
      "if [ -d sub ]; then cd sub; fi",
      "for d in a b; do cd $d && ls; done",
      `ls | while read d; do cd ${plain}; done`,
      `{ cd ${plain} | cat; }`,
      `cd ${plain} | cat`,
      "if [ -d sub ]; then\n  cd sub\nfi",
      "for d in a; do\n  cd $d\ndone",
    ])
      assert.equal(denied(await outcome({ cwd: repo, tool_input: { command: `${lead}; git worktree add ../x` } }, repo)), true, lead)
    // then 은 조건의 cd 가 성공해야 돈다. else 와 fi 뒤는 원래 폴더일 수 있다
    const inCondition = (command: string) => outcome({ cwd: repo, tool_input: { command } }, repo)
    assert.equal(await inCondition(`if cd ${plain}; then git worktree add ../x; fi`), null)
    assert.equal(await inCondition(`if cd ${plain} && ls; then git worktree add ../x; fi`), null)
    assert.equal(denied(await inCondition(`if cd ${plain}; then ls; else git worktree add ../x; fi`)), true)
    assert.equal(denied(await inCondition(`if cd ${plain}; then ls; fi; git worktree add ../x`)), true)
    assert.equal(denied(await outcome({ cwd: plain, tool_input: { command: `if cd ${repo}; then git worktree add ../x; fi` } }, repo)), true)
  })

  test("여러 줄로 쓴 조건문과 묶음도 한 줄로 쓴 것과 같게 판정한다", async () => {
    const repo = makeRepo(true)
    const other = makeRepo(true)
    const plain = makeRepo(false)
    const run = (command: string) => outcome({ cwd: repo, tool_input: { command } }, repo)
    for (const text of [
      `if cd ${plain}; then ls; else git worktree add ../x; fi`,
      `if [ -d s ]; then cd ${plain}; else git worktree add ../x; fi`,
      `if [ -d s ]; then cd ${plain}; fi; git worktree add ../x`,
      `if [ -d s ]; then f() { cd ${plain}; }; cd ${plain}; fi; git worktree add ../x`,
      `[ -d s ] && { cd ${plain}; ls; }; git worktree add ../x`,
      `for d in a; do cd ${plain}; done; git worktree add ../x`,
      `{ cd ${other}; git worktree add ../x; }`,
    ])
      for (const command of [text, text.replaceAll("; ", "\n"), text.replace(/; /g, "\n").replace(/\b(then|else|do) |(\{) /g, "$1$2\n")]) assert.equal(denied(await run(command)), true, command)
    for (const command of [
      `case $x in a) cd ${plain};; esac; git worktree add ../x`,
      `case $x in\n  a) cd ${plain} ;;\n  b) git worktree add ../x ;;\nesac`,
      // 옮길 폴더가 있는지 모르면 옮기지 못했을 수 있다
      "while read -r d; do cd $d; git worktree add ../x; done",
      "for d in no-such; do cd $d; git worktree add ../x; done",
    ])
      assert.equal(denied(await run(command)), true, command)
    // 묶음 안에서는 옮긴 폴더만 본다
    for (const text of [
      `{ cd ${other} && git worktree add ${slot(other)}; }`,
      `if [ -d s ]; then cd ${other} && git worktree add ${slot(other)}; fi`,
      `if [ -d s ]; then cd ${plain}; git worktree add ../x; fi`,
      `for d in a; do cd ${other} && git worktree add ${slot(other)}; done`,
    ])
      for (const command of [text, text.replace(/; /g, "\n").replace(/\b(then|do) |(\{) /g, "$1$2\n")]) assert.equal(await run(command), null, command)
  })

  test("늘 도는 묶음과 끝내는 갈래는 옮긴 폴더만 남기고, 돌지 않을 수 있으면 원래 폴더도 본다", async () => {
    const repo = makeRepo(true)
    const other = makeRepo(true)
    const plain = makeRepo(false)
    const run = (command: string) => outcome({ cwd: repo, tool_input: { command } }, repo)
    const add = `git worktree add ${slot(other)}`
    for (const command of [
      `{\n  cd ${other}\n  git fetch\n} >/dev/null\n${add}`,
      `{ cd ${other}; } && ${add}`,
      `if [ -d s ]; then\n  cd ${other}\nelse\n  exit 1\nfi\n${add}`,
      `if [ -d s ]; then echo no; exit 1; else cd ${other}; fi; ${add}`,
      `if [ -d s ]; then cd ${other}; elif [ -d t ]; then cd ${other}; else exit 1; fi; ${add}`,
      `case $x in\n  a)\n    cd ${other}\n    ;;\n  *)\n    exit 1\n    ;;\nesac\n${add}`,
    ])
      assert.equal(await run(command), null, command)
    for (const command of [
      `[ -d s ] &&\n{\n  cd ${plain}\n}\ngit worktree add ../x`,
      `{ cd ${plain}; } | cat; git worktree add ../x`,
      `ls | { cd ${plain}; }; git worktree add ../x`,
      `{ cd ${plain}; } &\ngit worktree add ../x`,
      `{ exit 1; } | cat; git worktree add ../x`,
      `go()\n{\n  exit 1\n}\ngit worktree add ../x`,
      `go() { cd ${plain}; }\ngit worktree add ../x`,
      "if [ -d s ]; then exit 1; fi; git worktree add ../x",
      "if [ -d s ]; then ls; else [ -d t ] || exit 1; fi; git worktree add ../x",
      "if [ -d s ]; then (exit 1); else exit 1; fi; git worktree add ../x",
      `case $x in\n  (a) cd ${plain} ;;\n  (b) git worktree add ../x ;;\nesac`,
      `case $x in (a) cd ${plain};; (b) git worktree add ../x;; esac`,
      "case $x in (a) git worktree add ../x;; esac",
      `case $x in a) (cd ${plain}; ls); git worktree add ../x;; esac`,
      `(case $x in a) cd ${plain};; esac; git worktree add ../x)`,
      `case $x in a) case $y in b) ls;; esac; (cd ${plain}); git worktree add ../x;; esac`,
      `cd ${plain}; case $x in a) cd ${repo}; case $y in b) ls;; esac; (ls); git worktree add ../x;; esac`,
    ])
      assert.equal(denied(await run(command)), true, command)
  })

  test("$( ) 안의 exit 는 바깥 셸을 끝내지 않아 뒤의 git worktree 를 계속 본다", async () => {
    const repo = makeRepo(true)
    const run = (command: string) => outcome({ cwd: repo, tool_input: { command } }, repo)
    for (const command of [
      "if a; then echo $(b; exit 1); git worktree add ../out; fi",
      "{ echo $(b; exit); git worktree add ../out; }",
      "echo $(b; if x; then exit 1; else exit 2; fi); git worktree add ../out",
      'if a; then echo "$(b; exit 1)"; git worktree add ../out; fi',
    ])
      assert.equal(denied(await run(command)), true, command)
    // 바깥 셸의 exit 뒤와 허용 자리는 그대로 통과한다
    for (const command of ["if a; then echo $(b); exit 1; git worktree add ../out; fi", `if a; then echo $(b; exit 1); git worktree add ${slot(repo)}; fi`])
      assert.equal(await run(command), null, command)
  })

  test("백틱은 $( ) 처럼 읽어 안의 exit 뒤에도 바깥의 git worktree 를 계속 본다", async () => {
    const repo = makeRepo(true)
    const run = (command: string) => outcome({ cwd: repo, tool_input: { command } }, repo)
    for (const command of ["if a; then echo `b; exit 1`; git worktree add ../out; fi", "if a; then x=`b\nexit 1`; git worktree add ../out; fi", "out=`git worktree add ../out`"])
      assert.equal(denied(await run(command)), true, command)
    for (const command of ["if a; then echo `b`; exit 1; git worktree add ../out; fi", `if a; then echo \`b; exit 1\`; git worktree add ${slot(repo)}; fi`, "echo '`'; echo \\`; echo ok"])
      assert.equal(await run(command), null, command)
  })

  test("인자 안 명령 치환의 cd 는 바깥 폴더를 바꾸지 않는다", async () => {
    const repo = makeRepo(true)
    const plain = makeRepo(false)
    const run = (command: string, cwd = repo) => outcome({ cwd, tool_input: { command } }, repo)
    for (const command of [`echo $(ls; cd ${plain}); git worktree add ../x`, `echo \`ls; cd ${plain}\`; git worktree add ../x`, `echo $(ls; cd ${plain} && pwd | cat); git worktree add ../x`])
      assert.equal(denied(await run(command)), true, command)
    assert.equal(await run(`echo $(ls; cd ${repo}); git worktree add ../x`, plain), null)
    // 치환 안에서는 옮긴 폴더로 보고, 바깥 cd 가 옮긴 폴더는 치환이 닫혀도 남는다
    assert.equal(denied(await run(`echo $(ls; cd ${repo}; git worktree add ../x)`, plain)), true)
    assert.equal(await run(`cd ${plain} $(ls; pwd); git worktree add ../x`), null)
    assert.equal(denied(await run(`cd ${plain} $(ls; git worktree add ../x)`)), true)
  })

  test("for 로 여러 저장소를 돌면 값마다 옮긴 폴더에서만 판정한다", async () => {
    const [a, b] = [makeRepo(true), makeRepo(true)]
    const names = `${basename(a)} ${basename(b)}`
    const run = (command: string) => outcome({ cwd: a, tool_input: { command } }, a)
    const root = dirname(a)
    for (const [open, close] of [
      ["; do ", "; done"],
      ["\ndo\n  ", "\ndone"],
    ]) {
      assert.equal(await run(`for r in ${names}${open}cd ${root}/$r && git worktree add worktrees/$r/x${close}`), null)
      assert.equal(await run(`for r in ${names}${open}(cd ${root}/$r && git worktree add worktrees/$r/x)${close}`), null)
      assert.equal(denied(await run(`for r in ${names}${open}cd ${root}/$r && git worktree add worktrees/${basename(a)}/x${close}`)), true)
    }
  })

  test("시프트와 EOF) 로 끝나는 heredoc 뒤의 git worktree 도 자리 밖이면 거부한다", async () => {
    const repo = makeRepo(true)
    for (const lead of ["echo $((1<<2))", "echo ${a[1<<1]}", "x=$(cat <<EOF\n본문\nEOF)", "[[ 1 -eq 1<<2 ]]"])
      assert.equal(denied(await outcome({ cwd: repo, tool_input: { command: `${lead}\ngit worktree add ../x` } }, repo)), true, lead)
  })

  test("심볼릭 링크로 들어간 저장소에서도 허용 자리는 통과하고 자리 밖은 거부한다", async () => {
    const repo = makeRepo(true)
    const links = realpathSync(mkdtempSync(join(tmpdir(), "hook-link-")))
    trash.push(links)
    const link = join(links, "link")
    symlinkSync(repo, link)
    const target = `worktrees/${basename(repo)}/probe`
    assert.equal(await outcome({ cwd: link, tool_input: { command: `git worktree add ${target}` } }, repo), null)
    assert.equal(await outcome({ cwd: link, tool_input: { command: `git worktree add ${join(link, target)}` } }, repo), null)
    for (const outside of ["worktrees/other/probe", "../x"]) assert.equal(denied(await outcome({ cwd: link, tool_input: { command: `git worktree add ${outside}` } }, repo)), true, outside)
  })

  test("다른 저장소를 가리키는 링크 폴더를 함께 써도 폴더마다 제 저장소로 판정한다", async () => {
    const [repo, plain] = [makeRepo(true), makeRepo(false)]
    mkdirSync(join(repo, "backend"))
    mkdirSync(join(plain, "sub"))
    symlinkSync(join(repo, "backend"), join(plain, "link"))
    symlinkSync(repo, join(plain, "rtop"))
    symlinkSync(join(plain, "sub"), join(repo, "plink"))
    for (const [command, cwd, deny] of [
      ["git worktree add ../z; git -C link worktree add ../../z", plain, true],
      ["git worktree add ../z; git -C rtop worktree add ../z", plain, true],
      ["git -C plink worktree add ../../z; git worktree add ../z", repo, true],
      ["git -C plink worktree add ../../z", repo, false],
      ["git worktree add ../z; git -C sub worktree add ../../z", plain, false],
      ["git -C backend worktree add ../../z", repo, true],
    ] as const)
      assert.equal(denied(await outcome({ tool_name: "Bash", tool_input: { command }, cwd }, cwd)), deny, command)
  })

  test("저장소를 찾은 답은 git 이 같은 답을 내는 폴더끼리만 나눠 쓴다", (t) => {
    const repo = makeRepo(true)
    for (const name of ["sub/deep", "locked", "bare"]) mkdirSync(join(repo, name), { recursive: true })
    writeFileSync(join(repo, "file.txt"), "")
    symlinkSync("refs/heads/main", join(repo, "bare", "HEAD"))
    chmodSync(join(repo, "locked"), 0o600)
    t.after(() => chmodSync(join(repo, "locked"), 0o700))
    // 저장소 맨 위에서만 답하는 git 이다. 다른 폴더의 null 이 맨 위로 옮겨 오면 떨어진다
    const asksOf = (folders: string[]) => {
      const asked: string[] = []
      const rootOf = rootFinder((dir) => (asked.push(dir), dir === repo ? repo : null))
      return { answers: folders.map((name) => rootOf(join(repo, name))), asked: asked.length }
    }
    // 같은 저장소 안의 폴더는 한 번만 묻는다
    assert.deepEqual(asksOf([".", "sub", "sub/deep"]), { answers: [repo, repo, repo], asked: 1 })
    // 파일, 없는 폴더에는 묻지 않는다. root 로 돌면 locked 에도 들어갈 수 있다
    const closed = ["file.txt", "none", ...(process.getuid?.() === 0 ? [] : ["locked"])]
    assert.deepEqual(asksOf([...closed, "."]), { answers: [...closed.map(() => null), repo], asked: 1 })
    // 가리키는 곳이 없는 HEAD 도 다른 저장소의 표시다
    assert.deepEqual(asksOf(["bare", "."]), { answers: [null, repo], asked: 2 })
    // 저장소를 찾는 방법을 바꾸는 환경 변수가 있으면 폴더마다 묻는다
    for (const name of ["GIT_DIR", "GIT_CEILING_DIRECTORIES"]) {
      const before = process.env[name]
      process.env[name] = join(repo, "sub")
      try {
        assert.deepEqual(asksOf(["sub", "."]), { answers: [null, repo], asked: 2 }, name)
      } finally {
        if (before === undefined) delete process.env[name]
        else process.env[name] = before
      }
    }
  })

  test("move 의 둘째 경로만 자리와 비교한다", async () => {
    const repo = makeRepo(true)
    for (const [target, reject] of [
      [slot(repo), false],
      [join(repo, "outside"), true],
    ] as const) {
      const output = await outcome({ cwd: repo, tool_input: JSON.stringify({ command: `git worktree move old ${target}` }) }, repo)
      assert.equal(denied(output), reject, target)
    }
  })

  test("git 이 인자에만 있으면 거부하지 않는다", async () => {
    const repo = makeRepo(true)
    for (const command of ["echo git worktree add outside", "ls git worktree add outside"]) {
      assert.equal(await outcome({ cwd: repo, tool_input: { command } }, repo), null, command)
    }
  })

  test("sudo 와 env 와 command 로 실행한 git worktree 는 자리 밖이면 거부한다", async () => {
    const repo = makeRepo(true)
    const outside = join(repo, "outside")
    for (const command of [
      `sudo git worktree add ${outside}`,
      `sudo -u root git worktree add ${outside}`,
      `sudo -- git worktree add ${outside}`,
      `env FOO=1 git worktree add ${outside}`,
      `env -u FOO git worktree add ${outside}`,
      `command git worktree add ${outside}`,
      `command -p git worktree add ${outside}`,
    ]) {
      const output = await outcome({ cwd: repo, tool_input: { command } }, repo)
      assert.equal(denied(output), true, command)
    }
    assert.equal(await outcome({ cwd: repo, tool_input: { command: `sudo git worktree add ${slot(repo)}` } }, repo), null)
    assert.equal(await outcome({ cwd: repo, tool_input: { command: "command -v git worktree add outside" } }, repo), null)
  })

  test("here-document 본문의 git worktree 는 명령으로 보지 않는다", async () => {
    const repo = makeRepo(true)
    for (const command of ["cat <<'EOF'\ngit worktree add outside\nEOF", "cat <<EOF\ngit worktree add outside\nEOF", "cat <<-EOF\n\tgit worktree add outside\n\tEOF"]) {
      assert.equal(await outcome({ cwd: repo, tool_input: { command } }, repo), null, command)
    }
  })

  test("주석 안의 git worktree 는 명령으로 보지 않는다", async () => {
    const repo = makeRepo(true)
    for (const command of ["# example; git worktree add outside\nprintf done", "echo hi # ; git worktree add outside"]) {
      assert.equal(await outcome({ cwd: repo, tool_input: { command } }, repo), null, command)
    }
  })

  test("주석 다음 줄의 git worktree 는 자리 밖이면 거부한다", async () => {
    const repo = makeRepo(true)
    const output = await outcome({ cwd: repo, tool_input: { command: "# example; git worktree add inside\ngit worktree add outside" } }, repo)
    assert.equal(denied(output), true)
    const hashed = await outcome({ cwd: repo, tool_input: { command: "echo foo#bar; git worktree add outside" } }, repo)
    assert.equal(denied(hashed), true)
  })

  test("역슬래시로 이은 다음 줄의 경로를 자리와 비교한다", async () => {
    const repo = makeRepo(true)
    const allowed = slot(repo)
    const outside = join(repo, "outside")
    assert.equal(await outcome({ cwd: repo, tool_input: { command: `git worktree add \\\n${allowed}` } }, repo), null)
    const output = await outcome({ cwd: repo, tool_input: { command: `git worktree add \\\n${outside}` } }, repo)
    assert.equal(denied(output), true)
  })

  test("here-document 다음의 git worktree 는 자리 밖이면 거부한다", async () => {
    const repo = makeRepo(true)
    for (const command of ["cat <<'EOF'\nbody\nEOF\ngit worktree add outside", "cat <<'EOF'; git worktree add outside\nbody\nEOF"]) {
      const output = await outcome({ cwd: repo, tool_input: { command } }, repo)
      assert.equal(denied(output), true, command)
    }
  })

  test("따옴표 안의 git worktree 는 명령으로 나누지 않는다", async () => {
    const repo = makeRepo(true)
    for (const command of ['git commit -q -m "feat: 설명\n\ngit worktree add 로 만든 워크트리는 숨는다"', "git commit -m 'a; git worktree add outside'", 'echo "x | git worktree add outside"']) {
      assert.equal(await outcome({ cwd: repo, tool_input: { command } }, repo), null, command)
    }
  })

  test("따옴표 밖의 줄바꿈과 && 와 세미콜론은 명령을 나눈다", async () => {
    const repo = makeRepo(true)
    for (const command of ["pwd\ngit worktree add outside", "pwd && git worktree add outside", 'echo "a;b"; git worktree add outside']) {
      const output = await outcome({ cwd: repo, tool_input: { command } }, repo)
      assert.equal(denied(output), true, command)
    }
  })

  test("깨진 JSON 은 빈 출력으로 통과한다", async () => {
    const repo = makeRepo(true)
    const r = await invoke("{", repo)
    assert.deepEqual({ code: r.code, stdout: r.stdout, stderr: r.stderr }, { code: 0, stdout: "", stderr: "" })
  })

  test("Claude 와 Codex 입력에서 거부 JSON 은 hookSpecificOutput 만 가진다", async () => {
    const repo = makeRepo(true)
    const common = {
      session_id: "test-session",
      transcript_path: "/tmp/test-transcript",
      cwd: repo,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_use_id: "test-call",
    }
    for (const runtime of [{ permission_mode: "default" }, { turn_id: "test-turn" }]) {
      for (const [target, reject] of [
        [slot(repo), false],
        [join(repo, "outside"), true],
      ] as const) {
        const output = await outcome({ ...common, ...runtime, tool_input: { command: `git worktree add ${target}`, description: "test" } }, repo)
        if (!reject) {
          assert.equal(output, null)
          continue
        }
        assert.ok(output)
        assert.deepEqual(Object.keys(output).sort(), ["hookSpecificOutput"])
        const specific = output.hookSpecificOutput
        assert.deepEqual(Object.keys(specific).sort(), ["hookEventName", "permissionDecision", "permissionDecisionReason"])
        assert.equal(specific.hookEventName, "PreToolUse")
        assert.equal(specific.permissionDecision, "deny")
        assert.equal(typeof specific.permissionDecisionReason, "string")
        assert.match(specific.permissionDecisionReason, /워크트리 자리 밖입니다/)
      }
    }
  })

  test("다른 도구와 PostToolUse 는 셸로 읽지 않는다", async () => {
    const repo = makeRepo(true)
    for (const fields of [{ tool_name: "apply_patch" }, { tool_name: "Write" }, { hook_event_name: "PostToolUse" }]) {
      assert.equal(await outcome({ cwd: repo, ...fields, tool_input: { command: "git worktree add outside" } }, repo), null, JSON.stringify(fields))
    }
  })

  test("exec_command 와 shell_command 도 자리 밖을 거부한다", async () => {
    const repo = makeRepo(true)
    for (const tool of ["exec_command", "shell_command"]) {
      const output = await outcome({ cwd: repo, tool_name: tool, tool_input: { command: "git worktree add outside" } }, repo)
      assert.equal(denied(output), true, tool)
    }
  })

  test("remove 와 list 는 거부하지 않는다", async () => {
    const repo = makeRepo(true)
    for (const command of ["git worktree remove outside", "git worktree list"]) {
      assert.equal(await outcome({ cwd: repo, tool_input: { command } }, repo), null, command)
    }
  })

  test("-b 값은 경로로 보지 않고 이름만 같은 옆 폴더는 거부한다", async () => {
    const repo = makeRepo(true)
    assert.equal(await outcome({ cwd: repo, tool_input: { command: `git worktree add -b branch ${slot(repo)}` } }, repo), null)
    const cousin = join(repo, "worktrees", `${basename(repo)}x`, "probe")
    const output = await outcome({ cwd: repo, tool_input: { command: `git worktree add -b branch ${cousin}` } }, repo)
    assert.equal(denied(output), true)
  })

  test("풀 수 없는 변수가 있으면 뒤의 허용 경로가 있어도 거부한다", async () => {
    const repo = makeRepo(true)
    const output = await outcome({ cwd: repo, tool_input: { command: `git worktree add $NO_SUCH_WT_PATH; git worktree add ${slot(repo)}` } }, repo)
    assert.equal(denied(output), true)
    assert.match(output?.hookSpecificOutput.permissionDecisionReason ?? "", /\$NO_SUCH_WT_PATH/)
  })

  test("for 의 낱말을 알면 값마다 자리를 보고, 하나라도 밖이거나 값을 모르면 거부한다", async () => {
    const repo = makeRepo(true)
    const parent = dirname(slot(repo))
    // 환경 변수 n 이 있어도 반복문의 n 으로 읽지 않는다
    const run = (command: string) => outcome({ cwd: repo, tool_input: { command } }, repo, { n: "a" })
    for (const command of [
      `for n in a b; do git worktree add ${parent}/$n; done`,
      `for n in a b; do git worktree add "worktrees/${basename(repo)}/$n" -b "$n"; done`,
      `for n in a b\ndo\n  git worktree add ${parent}/$n\ndone`,
      `for n in a b; do P=${parent}/$n; git worktree add $P; done`,
      `for n in a b; do for m in c d; do git worktree add ${parent}/$n-$m; done; done`,
      `D=${parent}; for p in "$D/a" "$D/b"; do git worktree add "$p"; done`,
      `for n in a b; do echo $n; done; for n in c d; do git worktree add ${parent}/$n; done`,
    ])
      assert.equal(await run(command), null, command)
    for (const command of [
      `for n in a ../../../x; do git worktree add ${parent}/$n; done`,
      `for n in ../../../x a; do git worktree add ${parent}/$n; done`,
      "for n in a b; do git worktree add ../$n; done",
      `for n in a ../../../x; do P=${parent}/$n; git worktree add $P; done`,
      `for n in $(ls); do git worktree add ${parent}/$n; done`,
      `for n in a $UNKNOWN_NAMES; do git worktree add ${parent}/$n; done`,
      `for n in *; do git worktree add ${parent}/$n; done`,
      `for n; do git worktree add ${parent}/$n; done`,
      `while read -r name; do git worktree add ${parent}/$name; done < names`,
      // 모르는 값을 다른 변수에 옮겨도, 앞에서 같은 이름을 정했어도 모르는 값이다
      `for n in $(ls); do P=${parent}/$n; git worktree add $P; done`,
      `while read -r name; do P=${parent}/$name; git worktree add $P; done < names`,
      `name=a; while IFS= read -r name; do git worktree add ${parent}/$name; done < names`,
    ])
      assert.equal(denied(await run(command)), true, command)
  })

  test("for 의 숫자 범위는 셸처럼 펼쳐 값마다 자리를 보고, 펼칠 수 없으면 거부한다", async () => {
    const repo = makeRepo(true)
    const parent = dirname(slot(repo))
    const run = (command: string) => outcome({ cwd: repo, tool_input: { command } }, repo)
    for (const words of ["{1..3}", "{3..1}", "t{01..10..3}", "a {1..2} b"]) assert.equal(await run(`for n in ${words}; do git worktree add ${parent}/$n; done`), null, words)
    // 펼친 값 하나만 허용 자리 이름과 같다
    const digits = join(parent, "08")
    for (const command of [
      "for n in {1..3}; do git worktree add ../$n; done",
      `for n in {08..09}; do [ $n = 08 ] && git worktree add ${digits}; git worktree add ../$n; done`,
      `for n in {1..3} ../../../x; do git worktree add ${parent}/$n; done`,
      `for n in ../../../{1..3}; do git worktree add ${parent}/$n; done`,
      `for n in {1..$MAX}; do git worktree add ${parent}/$n; done`,
      `for n in {1..100000}; do git worktree add ${parent}/$n; done`,
      `for n in {1..3} *; do git worktree add ${parent}/$n; done`,
      `for n in {a,b}; do git worktree add ${parent}/$n; done`,
      `R={1..3}; for n in $R; do git worktree add ${parent}/$n; done`,
    ])
      assert.equal(denied(await run(command)), true, command)
  })

  test(".orch 가 없으면 자리 밖 git worktree add 를 허용한다", async () => {
    const repo = makeRepo(false)
    assert.equal(await outcome({ cwd: repo, tool_input: { command: "git worktree add outside" } }, repo), null)
  })

  test("저장소 안 ORCH_DIR 은 .orch 폴더 없이도 자리를 검사한다", async () => {
    const repo = makeRepo(false)
    const output = await outcome({ cwd: repo, tool_input: { command: "git worktree add outside" } }, repo, { ORCH_DIR: join(repo, "custom-orch") })
    assert.equal(denied(output), true)
  })

  test("저장소 밖 ORCH_DIR 과 저장소 루트 자체는 자리 검사를 켜지 않는다", async () => {
    const repo = makeRepo(false)
    for (const dir of ["/tmp/other-orch", repo]) {
      assert.equal(await outcome({ cwd: repo, tool_input: { command: "git worktree add outside" } }, repo, { ORCH_DIR: dir }), null, dir)
    }
  })

  test("cd 와 git -C 가 가리키는 저장소의 .orch 로 거부 여부를 정한다", async () => {
    const orch = makeRepo(true)
    const plain = makeRepo(false)
    assert.equal(await outcome({ cwd: orch, tool_input: { command: `cd ${plain}; git worktree add outside` } }, orch), null)
    assert.equal(denied(await outcome({ cwd: plain, tool_input: { command: `cd ${orch}; git worktree add outside` } }, plain)), true)
    assert.equal(await outcome({ cwd: orch, tool_input: { command: `git -C ${plain} worktree add outside` } }, orch), null)
    assert.equal(denied(await outcome({ cwd: plain, tool_input: { command: `git -C ${orch} worktree add outside` } }, plain)), true)
  })

  test("연결된 워크트리는 주 checkout 의 .orch 와 자리로 판정한다", async () => {
    const repo = makeRepo(true)
    const linked = join(repo, "linked")
    linkedWorktree(repo, linked)
    assert.equal(denied(await outcome({ cwd: linked, tool_input: { command: "git worktree add outside" } }, linked)), true)
    assert.equal(await outcome({ cwd: linked, tool_input: { command: `git worktree add ${slot(repo)}` } }, linked), null)
  })

  test("cd 뒤 worktree 는 이 훅만 거부하고 cd 뒤 commit 은 git 쓰기 훅만 거부한다", async () => {
    const repo = makeRepo(true)
    const worktree = JSON.stringify({ tool_name: "Bash", cwd: repo, tool_input: { command: `cd ${repo}; git worktree add outside` } })
    const commit = JSON.stringify({ tool_name: "Bash", cwd: repo, tool_input: { command: `cd ${repo}; git commit -m x` } })
    const pathOnWorktree = await invoke(worktree, repo)
    const cdOnWorktree = await inProcess(() => gitAfterCd(() => worktree), { cwd: repo, env: { ORCH_DIR: undefined } })
    assert.equal(JSON.parse(pathOnWorktree.stdout).hookSpecificOutput.permissionDecision, "deny")
    assert.equal(cdOnWorktree.stdout, "")
    const pathOnCommit = await invoke(commit, repo)
    const cdOnCommit = await inProcess(() => gitAfterCd(() => commit), { cwd: repo, env: { ORCH_DIR: undefined } })
    assert.equal(pathOnCommit.stdout, "")
    assert.equal(JSON.parse(cdOnCommit.stdout).hookSpecificOutput.permissionDecision, "deny")
  })

  test("인자에 든 명령 치환 안의 worktree 도 그 자리의 폴더에서 판정한다", async () => {
    const repo = makeRepo(true)
    const judged = async (command: string) => denied(await outcome({ cwd: repo, tool_input: { command } }, repo))
    for (const command of [
      "echo $(git worktree add ../x)",
      'echo "만든 곳: $(git fetch; git worktree add ../x)"',
      'printf %s "$(git worktree add "../x")"',
      "echo `git worktree add ../x`",
      'echo "`git worktree add ../x`"',
      "echo $(true && echo $(git worktree add ../x))",
      "D=../x; echo $(git worktree add $D)",
      "for d in a b; do echo $(git worktree add ../$d); done",
      'if [ -n "$(git worktree add ../x)" ]; then ls; fi',
      "export P=$(git worktree add ../x)",
      "cd /tmp $(git worktree add ../x)",
    ])
      assert.equal(await judged(command), true, command)
    for (const command of [
      `echo $(git worktree add ${slot(repo)})`,
      `echo "$(git worktree add ${slot(repo)})"`,
      "echo $(git worktree list)",
      "echo '$(git worktree add ../x)'",
      'echo "\\$(git worktree add ../x)"',
      "echo $(echo git worktree add ../x)",
      "cat <<'EOF'\n$(git worktree add ../x)\nEOF",
      // 치환 안의 cd 와 대입은 바깥을 바꾸지 않는다
      `echo "$(cd /)"; git worktree add worktrees/${basename(repo)}/probe`,
      `D=${slot(repo)}; echo "$(D=../x; git worktree list)"; git worktree add $D`,
    ])
      assert.equal(await judged(command), false, command)
  })

  test("Bash 규칙 목록에 이 파일이 있다", () => {
    assert.ok(BASH_RULES.some((rule) => rule.file === "block-worktree-path.ts"))
  })
})
