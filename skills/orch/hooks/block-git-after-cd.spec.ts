// cd 가 실패해도 원래 폴더에 git 쓰기를 하는 명령 가운데 `time cd`, `if ! cd` 의 then, case 갈래의 꼴과,
// cd, exit, `set -e` 를 알아보는 글의 경계(비슷한 글, 묶어 쓴 옵션, 앞에 붙는 낱말)를 본다.
// 그 밖의 꼴은 coordinator-hooks.spec.ts 가 본다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { inProcess } from "../tests/helpers/in-process.ts"
import { main } from "./block-git-after-cd.ts"

async function reasonOf(command: string): Promise<string> {
  const { code, stdout } = await inProcess(() => main(() => JSON.stringify({ tool_name: "Bash", tool_input: { command } })))
  assert.equal(code, 0, command)
  return stdout === "" ? "" : JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason
}

const denied = async (command: string) => (await reasonOf(command)) !== ""

async function check(deny: string[], pass: string[]) {
  for (const command of deny) assert.equal(await denied(command), true, `막아야 한다: ${command}`)
  for (const command of pass) assert.equal(await denied(command), false, `통과해야 한다: ${command}`)
}

describe("block-git-after-cd 의 time, if !, case", () => {
  test("time cd 는 cd 와 같게 본다", () =>
    check(
      ["time cd /r; git push", "time -p cd /r\ngit commit -m x", "(time cd /r; git push)", "time cd /r || true; git push"],
      [
        "time cd /r && git push",
        "time cd /r || exit 1; git push",
        "set -e; time cd /r; git push",
        "for d in a b; do time cd $d || continue; git push; done",
        "time cd /r; (cd /s && git push)",
        "echo time cd /r; git push",
      ],
    ))

  test("if ! cd 의 then 은 cd 가 실패했을 때 돌아 그 안의 git 쓰기를 거부한다", () =>
    check(
      [
        "if ! cd /r; then git push; fi",
        "if ! cd /r\nthen\n  echo no\n  git push\n  exit 1\nfi",
        "if ! cd /r 2>/dev/null; then git push; else ls; fi",
        "if ! time cd /r; then git push; fi",
        "if ! cd /r; then cd /s; git push; fi",
        "if ! cd /r; then (git push); fi",
        "if ! cd /r; then (mkdir a; git push; cd a); fi",
        "if ! cd /r; then { git push; } | cat; fi",
      ],
      [
        "if ! cd /r; then exit 1; fi; git push",
        "git push; if cd /r; then ls; fi; if cd /s; then ls; else exit 1; fi | cat",
        "for d in a b; do if ! cd $d; then continue; fi; git push; done",
        "if ! cd /r; then die no; fi; git push",
        "if ! cd /r; then echo no; else git push; fi",
        "if ! cd /r; then cd /s && git push; fi",
        "if ! cd /r; then (cd /s && git push); fi",
        "if ! cd /r; then mkdir /r; cd /r || exit 1; git push; fi",
        "set -e; if ! cd /r; then cd /s; git push; fi",
        "if ! cd /r; then cd /s && { git add .; git commit -m x; }; fi",
        'if ! cd "$wt"; then git worktree add "$wt" && cd "$wt" && { git add -A; git commit -m "x"; }; fi',
        "if ! cd /r; then cd /s && for f in 1 2; do ls; git push; done; fi",
        "if ! cd /r; then (mkdir -p /r && cd /r && git init && git commit -m x); fi",
        "if ! cd /r; then (mkdir -p /r && cd /r || exit 1; git push); fi",
        "if ! cd /r; then (time cd /s && git push); fi",
        "if ! cd /r; then (if cd /s; then git push; fi); fi",
        "if ! cd /r; then { mkdir /s && cd /s && git push; } | cat; fi",
        "if ! cd /r; then until cd /r; do sleep 1; done; git push; fi",
        "if ! cd /r; then case $x in a) cd /s && git push;; esac; fi",
      ],
    ))

  test("case 이름표 바로 뒤의 cd 는 같은 갈래의 git 쓰기만 막는다", () =>
    check(
      [
        "case $x in a) cd /s; git push;; esac",
        "case $x in (a) cd /s; git push;; esac",
        'case $x in a) ls;; "b c"|d) cd /s\ngit push\nesac',
        "case $x in a) { cd /s; git push; };; esac",
        "case $x in a) time cd /s; git push;; esac",
      ],
      [
        "case $x in a) cd X && git push;; esac",
        "case $x in a|b) cd X && git push;; esac",
        "case $x in a) cd X || exit 1; git push;; esac",
        "for d in a b; do case $d in a) cd $d || { echo no; continue; }; git push;; esac; done",
        "case $x in a) cd X;; b) git push;; esac",
        "set -e; case $x in a) cd X; git push;; esac",
        "case $x in a) cd X; (cd Y && git push);; esac",
        "case $x in a) cd X && case $y in b) ls; git push;; esac;; esac",
      ],
    ))

  test("pushd 나 공백 여럿으로 쓰거나 묶음 안에 든 time, if !, case 도 막는다", () =>
    check(
      [
        "time pushd /r; git push",
        "time   cd /r; git push",
        "if ! pushd /r; then git push; fi",
        "if  !  cd /r; then git push; fi",
        "{ if ! cd /r; then git push; fi; }",
        "if ! cd /r; then git push; elif a; then b; fi",
        "case $x in\n  a)\n    cd /s\n    git push\n    ;;\nesac",
        "{ case $x in a) cd /s; git push;; esac; }",
        "case $x in b) ls;& a) cd /s; git push;; esac",
      ],
      ["for d in a b; do time cd $d || break; git push; done"],
    ))

  test("if ! cd 의 then 을 막을 때만 그 까닭을 거절 문구에 더한다", async () => {
    assert.match(await reasonOf("if ! cd /r; then git push; fi"), /then 은 cd 가 실패했을 때 돈다/)
    assert.doesNotMatch(await reasonOf("cd /r; git push"), /then 은/)
  })

  test("되풀이한 긴 명령도 제한 시간 안에 판정한다", async () => {
    // 되풀이 수는 처리 시간이 길이의 제곱으로 늘면 1초를 넘고, 지금 구현은 0.2초 안팎에 끝나는 크기다. 짧은 `continue` 는 그만큼 더 되풀이한다.
    // 다른 프로세스 때문에 잠깐 느려진 것은 다시 재어 거른다. 제곱으로 느는 구현은 세 번 모두 넘는다
    const units: [string, number][] = [
      ["continue ", 40_000],
      ["a || { b; continue; }; ", 4_000],
      ["for x in $(ls) cd; do a; done; ", 4_000],
      ["case x in a) cd /r && b;; esac; ", 4_000],
      ["git --git-dir a --work-tree=b ", 4_000],
      ['"/usr/bin/git" a; ', 6_000],
    ]
    for (const [unit, times] of units) {
      const command = `${unit.repeat(times)}; cd /r && git push`
      const spent: number[] = []
      do {
        const started = performance.now()
        await reasonOf(command)
        spent.push(performance.now() - started)
      } while (spent.at(-1)! >= 1_000 && spent.length < 3)
      assert.ok(spent.at(-1)! < 1_000, `${unit}: ${spent.map(Math.round).join(", ")}ms`)
    }
  })
})

describe("block-git-after-cd 가 cd, exit, set -e 를 알아보는 글", () => {
  test("값이 없는 git 전역 옵션과 공백 여럿 뒤의 쓰기도 막고 이름이 비슷한 하위 명령은 막지 않는다", () =>
    check(["cd /r; git --paginate commit -m x", "cd /r; git -p push", "cd /r; git -P push", "cd /r; git --no-optional-locks commit -m x", "cd /r; git  -c  a=b  push"], ["cd /r; git pushx"]))

  test("값을 받는 git 전역 옵션은 값을 붙이거나 띄어 써도 건너뛰고 뒤의 하위 명령을 본다", () =>
    check(
      [
        "cd /r; git --git-dir=.git push",
        "cd /r; git --git-dir .git push",
        'cd /r; git --git-dir="$PWD/.git" --work-tree="$PWD" commit -m x',
        "cd /r; git --work-tree . commit -m x",
        "cd /r\ngit --work-tree=. -c a=b --no-pager reset --hard",
        "cd /r; git --exec-path=/x push",
        "cd /r; git --exec-path /x push",
      ],
      [
        "cd /r && git --git-dir=.git push",
        "cd /r; git --git-dir=.git status",
        "cd /r; git --git-dir push status",
        "cd /r; git --work-tree commit log",
        "cd /r; git --git-dir=.git -C /r push",
        "cd /r; git --exec-path; ls",
        "cd /r; echo 'git --git-dir=.git push'",
      ],
    ))

  test("명령 자리에 경로로 쓰거나 따옴표로 감싼 git 도 같은 명령으로 보고 인자와 인용한 글은 보지 않는다", () =>
    check(
      [
        "cd /r; /usr/bin/git push",
        "cd /r\n./bin/git commit -m x",
        'cd /r; "git" push',
        "cd /r; 'git' push",
        'cd /r; "/usr/bin/git" --git-dir=.git push',
        'cd /r; "$BIN/git" push',
        'cd /r; A=1 "git" push',
        "cd /r; if a; then /usr/bin/git push; fi",
        "(cd /r; /usr/bin/git push)",
        "x=$(cd /r; /usr/bin/git push)",
        "x=`cd /r; /usr/bin/git push`",
        'for d in a b; do cd $d; "git" commit -m x; done',
        // 이름을 바꿔 읽어도 뒤 글의 자리가 밀리지 않아야 대입 안의 명령 치환을 알아본다
        'set -e; /usr/local/bin/git fetch; D="$(mktemp -d)" && cd "$D"; git push',
      ],
      [
        'cd /r && "git" push',
        "cd /r && /usr/bin/git push",
        "cd /r; /usr/bin/git status",
        'cd /r; "git" -C /r push',
        "cd /r; /usr/bin/git-lfs push",
        "cd /r; /opt/legit push",
        'cd /r; grep "git" push.txt',
        'cd /r; echo "git" push',
        "cd /r; ls -l /usr/bin/git push",
        'cd /r; "git push"',
        "cd /r; echo '/usr/bin/git push'",
        "cd /r; git log --grep '\"git\" push'",
        "cd /r; cat > spec.md <<'EOF'\n/usr/bin/git push\n\"git\" push\nEOF",
        'cd /r; ls # "git" push',
      ],
    ))

  test("else, builtin, 묶음 안의 대입 뒤에 온 cd 와 인자 없는 cd 도 cd 로 본다", () =>
    check(["if a; then b; else cd /r; git push; fi", "builtin cd /r; git push", "my_dir=/x cd /r; git push", "{ A=1 cd /r; git push; }", "cd\ngit push"], []))

  test("exit 로 시작하지 않는 글과 && 로 이은 exit 는 cd 실패를 막은 것으로 보지 않는다", () =>
    check(
      [
        "cd /r || echo exit; git push",
        "cd /r || exit_now; git push",
        "cd /r || { echo noexit; }; git push",
        "cd /r || { exit_code=1; }; git push",
        "cd /r && exit; git push",
        "cd /r && return\ngit push",
        "if cd /r; then ls; else echo noexit; fi; git push",
        "if cd /r; then ls; else exit_code=1; fi; git push",
      ],
      ["cd /r ||\n  exit 1\ngit push"],
    ))

  test("set -e 는 명령일 때만 켜고 끈 것으로 보고 다른 글자와 묶은 옵션도 읽는다", () =>
    check(
      ["echo set -e; cd /r; git push", "set -e\nset +ue\ncd /r\ngit push", "set -e\nset +eu\ncd /r\ngit push", "set -e\n  set +e\ncd /r\ngit push"],
      ["set -Eeuo pipefail\ncd /r\ngit push", "set -e\necho set +e\ncd /r\ngit push"],
    ))

  test("set -e 뒤에서 실패할 수 있는 명령에 && 로 이은 cd 는 막고 실패하지 않는 명령에 이은 cd 는 통과시킨다", () =>
    check(
      [
        "set -e\nmake true && cd /r\ngit push",
        "set -e\nA=1 make && cd /r\ngit push",
        "set -e\necho x </no/f && cd /r\ngit push",
        "set -e\necho x >/dev/null2 && cd /r\ngit push",
        'set -e\nD="`mktemp -d`" && cd "$D"\ngit push',
      ],
      ["set -e\nprintf x && cd /r\ngit push", "set -e\n: && cd /r\ngit push", "set -e\ntrue && cd /r\ngit push", "set -e\necho x >> /dev/null && cd /r\ngit push"],
    ))

  test("조건에 pushd 를 두거나 앞 명령에 붙여 쓴 if 도 fi 뒤의 git 쓰기를 막는다", () => check(["if pushd /r; then ls; fi; git push", "ls;if cd /r; then ls; fi; git push"], []))

  test("cd 뒤에 && 로 이은 제어문은 안에 cd 가 없을 때만 통째로 건너뛰는 것으로 본다", () =>
    check(
      ["cd /r && for f in a; do case $f in a) cd s;; esac; ls; done && git push"],
      [
        "cd /r && until a; do b; c; done && git push",
        "cd /r && select f in a; do b; c; done && git push",
        "cd /r && if a; then { b; c; }; fi && git push",
        "cd /r && if a; then b; else { c; d; }; fi && git push",
        "cd /r && ! { b; c; } && git push",
        "cd /r && time { b; c; } && git push",
        "cd /r &&{ a; b; } && git push",
      ],
    ))

  test("파이프에 물린 제어문과 묶음은 종류와 앞에 붙은 낱말에 관계없이 안의 cd 와 멈춤이 밖에 미치지 않는다", () =>
    check(
      [
        "select d in x; do cd $d || exit 1; done | cat; git push",
        "if a; then cd /r || exit 1; fi | cat; git push",
        "if a; then b; elif c; then { cd /r || exit 1; } | cat; git push; fi",
        "if a; then b; else { cd /r || exit 1; } | cat; git push; fi",
        "while a; do { cd /r || exit 1; } | cat; git push; done",
        "{ pushd /r || exit 1; } | cat; git push",
        "{ set -o errexit; cd /r; ls; } | cat; git push",
        "{ set -ue; cd /r; ls; } | cat; git push",
        "{ set -Ee; cd /r; ls; } | cat; git push",
        "! { cd /r || exit 1; } | cat; git push",
        "time { cd /r || exit 1; } | cat; git push",
        "{ function f { ls; }; cd /r || exit 1; } | cat; git push",
        "{ cd /r || exit 1; echo ${x:-;}; } | cat; git push",
        "a |& { cd /r || exit 1; b; }; git push",
      ],
      [],
    ))
})
