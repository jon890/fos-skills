// 감싸지 않은 무거운 명령을 막는 규칙의 판정과, 안내하는 감싼 명령을 본다. 저장소는 임시 폴더에 `.git` 과 설정 파일만 만들어 흉내 낸다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { compileHeavy } from "../scripts/core/heavy.ts"
import { classify, laneOf, weightOf } from "../scripts/slot/heavy-slot.ts"
import { beforeRead, moveFolder } from "../tests/helpers/moved-folder.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { Lexer, main, unqueuedHeavy } from "./block-unqueued-heavy.ts"
import { readRepoConfig } from "./lib/repo-config.ts"
import { matchingRules } from "./lib/bash-rules.ts"

// 도움말(orch slot heavy --help)의 예시에, 쓰는 저장소의 light 에 있는 `cd` 와 `echo` 를 더했다
const HEAVY = {
  require_slot: ["^(\\S*/)?gradlew(\\s|$)", "^(bun|pnpm|npx) (run )?(playwright test|test:(browser|e2e))"],
  light: ["^(echo|cd|git|ls|cat|true|test|gh)(\\s|$)", "^(\\S*/)?gradlew( (--version|--stop|help))+$"],
}

let root: string
let repo: string
let worktree: string
let plain: string

function makeRepo(name: string, config?: string): string {
  const dir = join(root, name)
  mkdirSync(join(dir, ".git"), { recursive: true })
  mkdirSync(join(dir, "backend"))
  if (config !== undefined) {
    mkdirSync(join(dir, ".orch"))
    writeFileSync(join(dir, ".orch", "config.json"), config)
  }
  return dir
}

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "unqueued-heavy-")))
  repo = makeRepo("repo", JSON.stringify({ heavy: HEAVY }))
  plain = makeRepo("plain")
  worktree = join(root, "worktrees", "wt")
  mkdirSync(join(repo, ".git", "worktrees", "wt"), { recursive: true })
  mkdirSync(join(worktree, "backend"), { recursive: true })
  writeFileSync(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`)
})
after(() => rmSync(root, { recursive: true, force: true }))

const wrappedOf = (command: string, cwd = repo) => {
  const found = unqueuedHeavy(command, cwd)
  assert.ok(found, `막지 않았다: ${command}`)
  return found.wrapped
}

const passes = (command: string, cwd = repo) => assert.equal(unqueuedHeavy(command, cwd), null, `막았다: ${command}`)

const inputOf = (command: string, cwd: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd })

async function reasonOf(command: string, cwd = repo): Promise<string | null> {
  const { code, stdout } = await inProcess(() => main(() => inputOf(command, cwd)))
  assert.equal(code, 0)
  return stdout === "" ? null : JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason
}

describe("감싸지 않은 무거운 명령", () => {
  test("거절 글의 마지막 줄이 감싼 명령이고, 그 줄을 다시 넣으면 통과한다", async () => {
    for (const command of ["./gradlew test", "cd backend && ./gradlew test", "CI=1 ./gradlew test && echo ok"]) {
      const reason = await reasonOf(command)
      assert.match(reason ?? "", /heavy\.require_slot/)
      const line = reason?.split("\n").at(-1) ?? ""
      assert.match(line, /orch slot heavy -- \.\/gradlew test/)
      assert.equal(await reasonOf(line), null, line)
    }
  })

  test("cd, 환경 변수, 이어 쓴 명령, 리다이렉션은 그대로 두고 걸린 명령 앞에만 대기열을 끼운다", () => {
    const S = "orch slot heavy -- "
    const cases: [string, string][] = [
      ["./gradlew test", `${S}./gradlew test`],
      ["cd backend && ./gradlew test", `cd backend && ${S}./gradlew test`],
      ["JAVA_HOME=/jdk A='x y' ./gradlew test", `JAVA_HOME=/jdk A='x y' ${S}./gradlew test`],
      ["env -u CI A=1 ./gradlew test", `${S}env -u CI A=1 ./gradlew test`],
      ["PATH=/jdk/bin:$PATH ./gradlew test", `PATH=/jdk/bin:$PATH ${S}./gradlew test`],
      ["./gradlew test --tests 'a b' 2>&1 | tail -20", `${S}./gradlew test --tests 'a b' 2>&1 | tail -20`],
      ["./gradlew clean; bun run test:browser", `${S}./gradlew clean; ${S}bun run test:browser`],
      ["if ! ./gradlew test; then echo no; fi", `if ! ${S}./gradlew test; then echo no; fi`],
      ["(cd backend && ./gradlew test) > out.txt", `(cd backend && ${S}./gradlew test) > out.txt`],
      ["time ./gradlew test", `time ${S}./gradlew test`],
      ["nohup ./gradlew test > a.log &", `${S}nohup ./gradlew test > a.log &`],
      ["timeout -k 5 600 ./gradlew test", `${S}timeout -k 5 600 ./gradlew test`],
      ["sh gradlew test", `${S}sh gradlew test`],
      ["bash -lc 'cd backend && ./gradlew test'", `${S}bash -lc 'cd backend && ./gradlew test'`],
      ['echo "결과 $(./gradlew test)"', `echo "결과 $(${S}./gradlew test)"`],
      ["out=`./gradlew test`", `out=\`${S}./gradlew test\``],
      ["cat <<'EOF' > n.txt\nit's ./gradlew\nEOF\n./gradlew test", `cat <<'EOF' > n.txt\nit's ./gradlew\nEOF\n${S}./gradlew test`],
      ["# don't\n./gradlew test", `# don't\n${S}./gradlew test`],
      ["cd backend && \\\n  ./gradlew \\\n  test", `cd backend && \\\n  ${S}./gradlew \\\n  test`],
      ['"./gradlew" test', `${S}"./gradlew" test`],
      ["t() { ./gradlew test; }; t", `t() { ${S}./gradlew test; }; t`],
      ["echo $((1<<2)) && ./gradlew test", `echo $((1<<2)) && ${S}./gradlew test`],
      ["for m in a b; do ./gradlew :$m:test; done", `for m in a b; do ${S}./gradlew :$m:test; done`],
      ["bash -euo pipefail -c './gradlew test'", `${S}bash -euo pipefail -c './gradlew test'`],
      ["bash -o pipefail -c './gradlew test'", `${S}bash -o pipefail -c './gradlew test'`],
      ["bash -O extglob -c './gradlew test'", `${S}bash -O extglob -c './gradlew test'`],
      ["bash -o pipefail gradlew test", `${S}bash -o pipefail gradlew test`],
      ["export PATH=/jdk/bin:$PATH; ./gradlew test", `export PATH=/jdk/bin:$PATH; ${S}./gradlew test`],
      // 앞 명령만 감싸고 뒤는 빠뜨린 꼴
      [`${S}./gradlew build && ./gradlew test`, `${S}./gradlew build && ${S}./gradlew test`],
    ]
    for (const [command, wrapped] of cases) {
      assert.equal(wrappedOf(command), wrapped, command)
      passes(wrapped)
    }
  })

  test("감싸면 orch 를 찾지 못하는 꼴은 틀린 명령 대신 감싸는 형식을 안내한다", async () => {
    for (const command of ["PATH=/jdk/bin ./gradlew test", "command -p ./gradlew test", "exec -a name ./gradlew test", "export PATH=/x; ./gradlew test", "PATH=/x\n./gradlew test"]) {
      assert.equal(wrappedOf(command), null, command)
      const reason = await reasonOf(command)
      assert.match(reason ?? "", /bash -c '<명령 전체>'/)
      assert.ok(!reason?.includes("gradlew"), command)
    }
  })

  test("실행 도구와 그 옵션의 값, 시간 값 뒤에 있는 무거운 명령도 막는다", () => {
    for (const front of [
      "nice",
      "caffeinate -i",
      "/usr/bin/time -v",
      "sudo -u ci",
      "sudo --user ci",
      "sudo -g ci",
      "sudo --group ci",
      "env --unset CI",
      "env -C backend",
      "env --chdir backend",
      ...["timeout", "gtimeout"].flatMap((tool) => [`${tool} -s KILL 60`, `${tool} --signal KILL 60`]),
      ...["60s", "5m", "5h", "5d", "1.5h"].map((time) => `timeout ${time}`),
    ])
      assert.equal(wrappedOf(`${front} ./gradlew test`), `orch slot heavy -- ${front} ./gradlew test`)
    assert.ok(wrappedOf("bash +O extglob -c './gradlew test'"))
  })

  test("출력, 우선순위, 시간을 다루는 도구로 감싸고 옵션의 값을 띄어 써도 막고, 안내에 도구와 옵션을 그대로 둔다", () => {
    for (const front of [
      "stdbuf -oL",
      "stdbuf -i 0 -o L -e L",
      "stdbuf --output L",
      "ionice -c 3",
      "ionice -c2 -n 7",
      "ionice -t --class idle --classdata 7",
      'nice -n "$N"',
      "timeout -vs KILL 600",
      "/usr/bin/time -f %e",
      "/usr/bin/time -o t.txt",
      "/usr/bin/time -vo t.txt",
      "/usr/bin/time --format %e --output t.txt",
      'nice -n 5 ionice -c 3 timeout "$T" stdbuf -oL',
    ]) {
      const wrapped = `orch slot heavy -- ${front} ./gradlew test | tee a.log`
      assert.equal(wrappedOf(`${front} ./gradlew test | tee a.log`), wrapped)
      passes(wrapped)
    }
  })

  test("timeout 바로 뒤의 변수나 치환은 시간 값으로 보고 막는다", () => {
    for (const front of [
      'timeout "$T"',
      "timeout ${T:-600}",
      "timeout ${M}m",
      "timeout $((60 * 10))",
      "timeout $(cat t.txt)",
      'gtimeout -k 5 "$T"',
      'timeout -k "$K" --signal KILL "$T"',
      'timeout -vk 5 "$T"',
    ])
      assert.equal(wrappedOf(`${front} ./gradlew test`), `orch slot heavy -- ${front} ./gradlew test`)
  })

  // `orch slot heavy -- setsid -f 명령` 은 setsid 가 먼저 끝나 명령이 도는 동안 자리가 빈다
  test("setsid 로 띄우면 대기열을 setsid 바로 안쪽에 끼운다", async () => {
    for (const [front, command] of [
      ["setsid", "./gradlew test"],
      ["setsid -f", "./gradlew test > a.log 2>&1"],
      ["nohup setsid -w", "stdbuf -oL ./gradlew test &"],
      ["setsid", "bash -c 'cd backend && ./gradlew test'"],
    ]) {
      const wrapped = `${front} orch slot heavy -- ${command}`
      assert.equal(wrappedOf(`${front} ${command}`), wrapped)
      passes(wrapped)
    }
    // 앞 도구의 시간 제한이나 환경이 대기열에도 걸린다
    for (const front of ["env PATH=/x", "env -i", "timeout 600", 'nohup timeout "$T"', "sudo"]) assert.equal(wrappedOf(`${front} setsid ./gradlew test`), null)
    for (const front of ["env CI=1 setsid -f", "timeout 600 setsid -f -w", "timeout 600 setsid"])
      assert.match((await reasonOf(`${front} ./gradlew test`)) ?? "", /`setsid <옵션> orch slot heavy -- <나머지 명령>`.*없으면 `-w` 를 더한다/)
  })

  test("setsid 가 둘이면 마지막 것의 안쪽에 대기열을 끼운다", () => {
    for (const front of ["setsid nohup setsid -f", "setsid -w setsid"]) assert.equal(wrappedOf(`${front} ./gradlew test`), `${front} orch slot heavy -- ./gradlew test`)
  })

  test("`sh -c` 의 글 안에 setsid 가 있으면 바깥에서 감싼 명령 대신 감싸는 형식을 안내한다", async () => {
    for (const command of [
      "bash -c 'setsid -f ./gradlew test'",
      "bash -lc 'cd backend && nohup setsid ./gradlew test'",
      "timeout 600 bash -c 'setsid ./gradlew test'",
      "setsid bash -c 'setsid -f ./gradlew test'",
      `bash -c 'sh -c "setsid -f ./gradlew test"'`,
      "bash -c './gradlew build; /usr/bin/setsid -f ./gradlew test'",
    ]) {
      assert.equal(wrappedOf(command), null, command)
      assert.match((await reasonOf(command)) ?? "", /`setsid <옵션> orch slot heavy -- <나머지 명령>`/)
    }
    // 무거운 명령이 없거나 이미 감쌌으면 전처럼 통과한다
    for (const command of ["bash -c 'setsid -f ls'", "setsid -f orch slot heavy -- bash -c 'cd backend && ./gradlew test'"]) passes(command)
  })

  test("if 와 until 의 어느 자리에 있어도 막는다", () => {
    for (const command of ["if a; then ls; elif ./gradlew test; then ls; fi", "if a; then ls; else ./gradlew test; fi", "until ./gradlew test; do ls; done"]) assert.ok(wrappedOf(command))
  })

  test("앞 명령이 실행 도구나 옵션에서 끝나도 뒤의 무거운 명령을 막는다", () => {
    for (const front of ["env", "nohup -x", "timeout -s", "exec -a", "bash -c", "slot heavy"]) wrappedOf(`${front}; ./gradlew test`)
  })

  test("명령 앞에 리다이렉션을 적어도 막는다", () => {
    for (const front of ["> out.txt", ">| out.txt", ">&2", "<&0", "0<in.txt"]) assert.equal(wrappedOf(`${front} ./gradlew test`), `${front} orch slot heavy -- ./gradlew test`)
  })

  test("명령의 이름을 따옴표로 묶거나 줄을 이어 적어도 막는다", () => {
    for (const command of ["'./gradlew' test", '$"./gradlew" test', '"./gradle\\\nw" test', "./grad\\\nlew test"]) assert.equal(wrappedOf(command), `orch slot heavy -- ${command}`)
  })

  test("인자에 명령 치환이 있으면 light 의 낱말이 있어도 가벼운 호출로 보지 않는다", () => {
    assert.ok(wrappedOf("./gradlew $(cat task.txt) help"))
  })

  test("heredoc, 배열, 변수의 기본값, 백틱을 읽고 난 뒤의 무거운 명령도 막는다", () => {
    for (const front of [
      "cat <<-EOF\n\tx\n\tEOF\n",
      ...["'EOF'", '"EOF"', "\\EOF"].map((mark) => `cat <<${mark}\nx\\\nEOF\n`),
      "a=(\\( 2); ",
      'a=("(" 2); ',
      "a=($'\\'' 2); ",
      "a=(1#2); ",
      "echo ${x:-\\}}; ",
      "echo ${x:-a #}; ",
      "echo 'a\\'; ",
    ])
      assert.equal(wrappedOf(`${front}./gradlew test`), `${front}orch slot heavy -- ./gradlew test`)
    for (const command of ["a=(`./gradlew test`)", "echo $(echo `./gradlew test`)", "echo `ls` `./gradlew test`", 'echo $"$(./gradlew test)"', 'echo "$(./grad\\\nlew test)"'])
      assert.ok(wrappedOf(command))
  })

  test("다시 부를 명령은 붙여 쓴 구분 글자 뒤에 대기열을 끼우고, orch 를 찾을 수 있으면 빠뜨리지 않는다", () => {
    for (const [front, command] of [
      ["ls|", "./gradlew test"],
      ["ls&", "./gradlew test"],
      ["CI=1\t", "./gradlew\ttest"],
      ["PATH=${PATH}:/x ", "./gradlew test"],
      ["exec ", "./gradlew test"],
      ["time -p ", "./gradlew test"],
      ["echo PATH=/x; ", "./gradlew test"],
    ])
      assert.equal(wrappedOf(front + command), `${front}orch slot heavy -- ${command}`)
    for (const builtin of ["declare", "typeset -x"]) assert.equal(wrappedOf(`${builtin} PATH=/x; ./gradlew test`), null)
  })
})

test("light 로 시작하는 `bash -c` 글도 감싸면 대기열이 가벼운 명령으로 보지 않는다", () => {
  const heavy = compileHeavy(HEAVY)
  for (const script of ["cd backend\n./gradlew test", "echo $(./gradlew test)", "echo `./gradlew test`", "cd backend & ./gradlew test", "cd backend && ./gradlew test"]) {
    assert.equal(wrappedOf(`bash -c '${script}'`), `orch slot heavy -- bash -c '${script}'`)
    assert.equal(classify(["bash", "-c", script], heavy), "normal", script)
  }
  for (const script of ["cd backend && ls", "cd backend\nls", "echo a 2>&1", "ls &> a.txt"]) assert.equal(classify(["bash", "-c", script], heavy), "light", script)
  // require_slot 이 없는 저장소의 분류는 그대로다
  assert.equal(classify(["bash", "-c", "cd a\nls"], compileHeavy({ light: HEAVY.light })), "light")
})

test("안내한 셸 호출에도 맨 앞에 맞춘 exclusive, weights, long 이 적용된다", () => {
  const front = "^(\\S*/)?gradlew"
  const heavy = compileHeavy({ ...HEAVY, exclusive: [front], weights: { [front]: 3 }, long: [front] })
  const calls = [
    ["bash", "-c", "cd backend && ./gradlew test"],
    ["bash", "-c", "cd backend\n./gradlew test"],
    ["bash", "-c", "cd backend & ./gradlew test"],
    ["bash", "-c", 'echo "$(./gradlew test)"'],
    ["bash", "-euo", "pipefail", "-c", "./gradlew test"],
    ["/bin/bash", "-lc", "./gradlew test"],
  ]
  for (const argv of calls) assert.deepEqual([classify(argv, heavy), weightOf(argv, heavy, 4).weight, laneOf(argv, heavy)], ["exclusive", 3, "long"], argv.join(" "))
})

describe("막지 않는 명령", () => {
  test("이미 orch slot heavy 로 감싼 명령은 통과한다", () => {
    for (const command of [
      "orch slot heavy -- ./gradlew test",
      "cd backend && orch slot heavy --long -- ./gradlew test",
      "orch slot heavy -- bash -c 'cd backend && ./gradlew test'",
      '"$ORCH_BIN" slot heavy -- ./gradlew test',
      "node skills/orch/bin/orch.ts slot heavy -- ./gradlew test",
      "nohup orch slot heavy -- ./gradlew test &",
      'timeout "$T" stdbuf -oL orch slot heavy -- ./gradlew test',
    ])
      passes(command)
  })

  test("무거운 명령에 slot heavy 라는 인자가 있다고 이미 감싼 것으로 보지 않는다", () => {
    assert.ok(wrappedOf("./gradlew slot heavy"))
  })

  test("목록에 없는 스크립트는 통과한다", () => {
    for (const command of ["node scripts/dev/check-local.ts", "node scripts/dev/check-local.ts backend", "bun run lint", "ls"]) passes(command)
  })

  test("light 에 맞는 가벼운 호출은 통과하고, 무거운 일이 섞이면 막는다", () => {
    for (const command of ["./gradlew --version", "cd backend && ./gradlew --stop", "./gradlew help 2>&1 | head", "nohup ./gradlew --stop"]) passes(command)
    assert.ok(wrappedOf("./gradlew --stop && ./gradlew test"))
    assert.ok(wrappedOf("./gradlew help test"))
  })

  test("실행 도구의 이름이 다른 명령의 인자나 글에 있거나, 도구가 띄우는 명령이 가벼우면 통과한다", () => {
    for (const command of [
      "grep -rn setsid ./gradlew",
      "which stdbuf ionice ./gradlew",
      "echo timeout $T ./gradlew test",
      "git commit -m 'stdbuf -oL ./gradlew test 를 막는다'",
      "stdbuf -oL grep x ./gradlew",
      "/usr/bin/time -o ./gradlew ls",
      "ionice -c 3 ./gradlew --stop",
      // 시간 값 뒤의 변수는 명령이다
      "timeout 600 $LINT ./gradlew test",
      "timeout $T $LINT ./gradlew test",
      // 변수를 시간 값으로 보는 도구는 timeout 뿐이다
      ...["nohup", "nice", "ionice -c 3", "stdbuf -oL", "setsid", "env A=1", "sudo", "/usr/bin/time"].map((front) => `${front} $X ./gradlew test`),
    ])
      passes(command)
    passes("stdbuf -oL ./gradlew test", plain)
  })

  test("따옴표, heredoc, 주석, 다른 명령의 인자에 든 글은 통과한다", () => {
    for (const command of [
      "grep gradlew build.log",
      "grep -rn './gradlew test' docs",
      "git commit -m './gradlew test 를 돌린다; ./gradlew test'",
      'git commit -m "$(cat <<\'EOF\'\nfix: "대기열\n./gradlew test\n" don\'t\nEOF\n)"',
      "cat > run.md <<EOF\n./gradlew test\nEOF",
      "cat <<-A <<B\n./gradlew a\n\tA\n./gradlew b\nB",
      "echo ok # ./gradlew test",
      "echo x > ./gradlew",
      "command -v ./gradlew",
      "args=(./gradlew test)",
      'echo "${X:-./gradlew test}"',
    ])
      passes(command)
  })

  test("무거운 명령이 없는 `sh -c` 는 다른 폴더로 옮겨 다시 읽어도 통과한다", () => {
    for (const command of ["bash -c ''", "bash -c 'cd backend && ls'", 'bash -c "$(cd $DIR)"', 'bash -c "$(./gradlew help)"', `sudo bash -c 'cd ${plain}; ./gradlew test'`]) passes(command)
    passes(`cd ${repo}; bash -c "cd ${plain}; $(ls)"`, plain)
  })

  test("따옴표로 한 낱말이 된 글, `<<-` 본문, 이름만 이어지는 다른 명령은 통과한다", () => {
    for (const command of [
      '"./gradlew test"; ls',
      "a\\ ./gradlew test",
      "cat <<-EOF\n\t./gradlew test\n\tEOF",
      "cat <<EOF\nx\n\tEOF\n./gradlew test\nEOF",
      "command -V ./gradlew",
      "nohup x3 ./gradlew test",
    ])
      passes(command)
  })

  test("앞을 고정하지 않은 정규식도 공백이 든 따옴표 글로는 막지 않는다", () => {
    const loose = makeRepo("loose", JSON.stringify({ heavy: { require_slot: ["gradlew"] } }))
    passes("git commit -m 'gradlew 를 고친다'", loose)
    assert.ok(wrappedOf("./gradlew test", loose))
  })

  test("따옴표가 닫히지 않아 셸도 돌리지 못하는 글은 통과한다", () => {
    for (const command of ["./gradlew 'test", './gradlew "test', "./gradlew $(test", "./gradlew $'a\\'"]) passes(command)
  })
})

describe("셸 글을 낱말로 나누기", () => {
  // 나아가지 않는 자리가 있으면 메모리가 다 찰 때까지 돌아 훅 전체가 죽는다. 그 전에 던져 실패로 보인다
  function readForward(command: string): Lexer | null {
    const proto = Lexer.prototype as any
    const { word } = proto
    proto.word = function* (this: any, ...args: unknown[]): Generator {
      const from = this.at
      const got = yield word.apply(this, args)
      if (this.at <= from) throw new Error(`${from} 에서 나아가지 않는다: ${JSON.stringify(command)}`)
      return got
    }
    try {
      return Lexer.read(command)
    } finally {
      proto.word = word
    }
  }

  test("셸이 구분 글자로 보지 않는 특수 공백은 낱말의 일부로 읽는다", () => {
    for (const space of ["\u00a0", "\u202f", "\u3000"]) {
      const words = readForward(`echo a${space}b ${space} c`)?.commands[0].words.map((word) => word.text)
      assert.deepEqual(words, ["echo", `a${space}b`, space, "c"])
      passes(`cd . && echo a${space}b`)
      assert.equal(wrappedOf(`echo a${space}b; ./gradlew test`), `echo a${space}b; orch slot heavy -- ./gradlew test`)
    }
  })

  test("어떤 글자가 어느 자리에 있어도 앞으로 나아간다", () => {
    const spaces = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter((char) => /\s/.test(char))
    const ascii = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code))
    const chars = [...new Set([...spaces, ...ascii])]
    for (const char of chars)
      for (const command of [
        char,
        `a${char}b`,
        `a ${char} b`,
        `"$(a${char}b)"`,
        `\`a${char}b\``,
        `$(\`${char}\`)`,
        `(a;${char}b)`,
        `x=(${char})`,
        `cat <<E${char}\nE\n`,
        `a <${char}b >${char}`,
        `"${char}`,
        `\${${char}}`,
      ])
        readForward(command)
    // 셸에서 뜻이 있는 글자를 섞은 글. 값이 늘 같게 만들어 실패를 다시 볼 수 있다
    const parts = ["a", " ", "\n", "\t", "\u00a0", "\u3000", "\\", "'", '"', "`", "$", "$(", "${", "((", "(", ")", "{", "}", "<", ">", "<<", "<(", "&", "|", ";", "#", "=", "1"]
    let seed = 1
    const next = () => (seed = (seed * 48_271) % 2_147_483_647)
    for (let i = 0; i < 20_000; i++) readForward(Array.from({ length: 1 + (next() % 12) }, () => parts[next() % parts.length]).join(""))
  })
})

describe("설정을 읽는 저장소", () => {
  test("설정이 없는 저장소와 저장소 밖은 통과한다", () => {
    passes("./gradlew test", plain)
    passes("cd backend && ./gradlew test", plain)
    passes("./gradlew test", root)
    passes("./gradlew test", join(root, "없는-폴더"))
  })

  test("설정이 없는 저장소에서 위치를 확인하는 사이 폴더가 옮겨져도 통과한다", async () => {
    const dir = makeRepo("moving-empty")
    mkdirSync(join(dir, ".orch"))
    const result = await beforeRead(
      join(dir, ".orch/config.json"),
      () => moveFolder(dir),
      () => readRepoConfig(dir),
      1,
      "lstatSync",
    )
    assert.equal(result, null)
  })

  test("옛 위치가 표지 파일이어도 가벼운 명령은 사전 확인에서 끝난다", () => {
    const dir = makeRepo("moved-marker", JSON.stringify({ heavy: HEAVY, approval: { commands: ["chat send"] } }))
    moveFolder(dir)
    assert.deepEqual(
      matchingRules(inputOf("ls", dir)).map(({ file }) => file),
      [],
    )
  })

  test("설정을 열기 직전에 폴더가 옮겨지면 새 경로에서 다시 읽는다", () => {
    const dir = makeRepo("moving", JSON.stringify({ heavy: HEAVY }))
    const files: string[] = []
    const config = readRepoConfig(dir, (file) => {
      files.push(file)
      if (files.length === 1) {
        renameSync(join(dir, ".orch"), join(dir, ".foreman"))
        mkdirSync(join(dir, ".foreman/store-gate"))
        writeFileSync(join(dir, ".foreman/store-gate/root.json"), "{}")
      }
      return readFileSync(file, "utf8")
    })
    assert.deepEqual(files, [join(dir, ".orch/config.json"), join(dir, ".foreman/config.json")])
    assert.deepEqual(JSON.parse(config!.text).heavy, HEAVY)
  })

  test("설정 링크가 끊기면 사전 확인과 무거운 명령 검사 모두 통과시키지 않는다", async () => {
    const dir = makeRepo("dangling", "{}")
    const file = join(dir, ".orch/config.json")
    rmSync(file)
    symlinkSync("lost.json", file)
    assert.match((await reasonOf("./gradlew test", dir)) ?? "", /config\.json/)
    assert.ok(matchingRules(inputOf("./gradlew test", dir)).some(({ file }) => file === "block-unqueued-heavy.ts"))
  })

  test("읽지 못하거나 값이 틀린 설정은 통과한다. 대기열이 거절할 설정도 같다", async () => {
    const bodies = [
      "{",
      "[]",
      JSON.stringify({ heavy: { ...HEAVY, require_slot: "gradlew" } }),
      JSON.stringify({ heavy: { ...HEAVY, light: ["("] } }),
      JSON.stringify({ heavy: { ...HEAVY, exclusiv: [] } }),
      JSON.stringify({ heavy: { light: HEAVY.light } }),
      JSON.stringify({ heavy: HEAVY, queu: {} }),
    ]
    for (const [i, body] of bodies.entries()) assert.equal(await reasonOf("./gradlew test", makeRepo(`broken-${i}`, body)), null, body)
  })

  test("워크트리에서 불러도 주 checkout 의 설정으로 막는다", async () => {
    for (const dir of [worktree, join(worktree, "backend")]) assert.match((await reasonOf("./gradlew test", dir)) ?? "", /orch slot heavy -- \.\/gradlew test$/)
  })

  test("cd 로 옮겨 간 저장소의 설정을 따르고, 괄호 안이나 실패할 cd 는 바깥에 남지 않는다", () => {
    assert.ok(wrappedOf(`cd ${repo}/backend && ./gradlew test`, plain))
    passes(`cd ${plain} && ./gradlew test`)
    assert.ok(wrappedOf(`(cd ${plain} && ls); ./gradlew test`))
    assert.ok(wrappedOf('cd "$DIR" && ./gradlew test'))
    assert.ok(wrappedOf("cd 없는-폴더; ./gradlew test"))
    for (const joined of ["&", "|"]) assert.ok(wrappedOf(`cd ${plain} ${joined} ./gradlew test`))
    for (const joined of ["&&", "&&\n", "||"]) assert.ok(wrappedOf(`cd ${plain} ${joined} ls & ./gradlew test`), joined)
    passes(`ls & cd ${plain} && ./gradlew test`)
    assert.ok(wrappedOf(`ls | cd ${plain}; ./gradlew test`))
    passes(`ls | cat; cd ${plain} || exit; ./gradlew test`)
  })

  test("pushd, 옵션이 붙은 cd, 파이프가 끝난 뒤의 cd 도 옮겨 간 저장소의 설정을 따른다", () => {
    for (const move of [`pushd ${repo};`, ...["-L", "-P", "-e", "--"].map((option) => `cd ${option} ${repo};`), `ls | cat\ncd ${repo};`]) assert.ok(wrappedOf(`${move} ./gradlew test`, plain), move)
    assert.ok(wrappedOf(`(cd ${repo}; (./gradlew test))`, plain))
    assert.ok(wrappedOf(`cd ${plain} |& ./gradlew test`))
    passes(`ls |& cd ${repo}; ./gradlew test`, plain)
  })

  test("대상을 적지 않은 cd 와 `~` 는 홈 폴더로 본다", async () => {
    const found = await inProcess(
      () => {
        for (const move of ["cd", "cd ~", "cd ~/backend"]) process.stdout.write(`${move} ${unqueuedHeavy(`${move}; ./gradlew test`, plain) !== null}\n`)
        return 0
      },
      { env: { ...process.env, HOME: repo, ORCH_DIR: undefined } },
    )
    assert.equal(found.stdout, "cd true\ncd ~ true\ncd ~/backend true\n")
  })

  test("ORCH_DIR 은 그 저장소 안을 가리킬 때만 따른다", async () => {
    const moved = makeRepo("moved")
    mkdirSync(join(moved, "conf"))
    writeFileSync(join(moved, "conf", "config.json"), JSON.stringify({ heavy: HEAVY }))
    const found = (dir: string, cwd: string) =>
      inProcess(
        () => {
          process.stdout.write(String(unqueuedHeavy("./gradlew test", cwd) !== null))
          return 0
        },
        { env: { ...process.env, ORCH_DIR: dir } },
      ).then(({ stdout }) => stdout)
    assert.equal(await found("conf", moved), "true")
    assert.equal(await found(join(repo, ".orch"), plain), "false")
    assert.equal(await found(join(plain, ".orch"), repo), "true")
  })
})

test("설정이 있는 저장소에서도 걸리지 않는 명령은 규칙의 자식 프로세스를 띄우지 않는다", () => {
  for (const command of ["ls", "cd backend && ls", "git status", "./gradlew --version"]) assert.deepEqual(matchingRules(inputOf(command, repo)), [], command)
  assert.deepEqual(
    matchingRules(inputOf("./gradlew test", repo)).map(({ file }) => file),
    ["block-unqueued-heavy.ts"],
  )
})

// 낱말마다 뒤의 글 전체를 다시 이으면 낱말 6만 개에서 20초가 넘는다. 훅의 제한 시간(15초)에 걸리면 모든 규칙의 거절이 사라진다
test("낱말이 많은 명령도 사전 확인이 제한 시간 안에 끝난다", () => {
  const long = `echo${" a".repeat(40_000)}`
  const started = performance.now()
  assert.deepEqual(matchingRules(inputOf(long, repo)), [])
  assert.deepEqual(
    matchingRules(inputOf(`${long}; ./gradlew test`, repo)).map(({ file }) => file),
    ["block-unqueued-heavy.ts"],
  )
  const took = performance.now() - started
  assert.ok(took < 3_000, `${took}ms`)
})

test("사전 확인은 워크트리, 하위 폴더, 다른 저장소로의 cd 에서도 규칙이 막을 명령을 빠뜨리지 않는다", () => {
  const picked = (command: string, cwd: string) => matchingRules(inputOf(command, cwd)).some(({ file }) => file === "block-unqueued-heavy.ts")
  for (const dir of [repo, join(repo, "backend"), worktree, join(worktree, "backend")]) assert.ok(picked("./gradlew test", dir), dir)
  assert.ok(picked(`cd ${repo} && ./gradlew test`, plain))
  assert.ok(!picked("./gradlew test", plain))
  for (const command of [
    "CI=1 nohup ./gradlew test &",
    "ls | sh gradlew test",
    "ls\n! time ./gradlew\ttest",
    "timeout 5 env A=1 ./gradlew test",
    'timeout "$T" ./gradlew test',
    "ionice -c 3 ./gradlew test",
  ]) {
    assert.ok(wrappedOf(command))
    assert.ok(picked(command, repo), command)
  }
})
