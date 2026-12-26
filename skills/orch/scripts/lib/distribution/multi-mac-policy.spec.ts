// 두 맥 경계의 공용 판정(lib/distribution/multi-mac-policy.ts)을 값만으로 본다. 임시 훅의 판정 사례를 옮겼다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import {
  allowedPeers,
  destinations,
  DYNAMIC_TARGET,
  inboxSender,
  judgeOrca,
  judgeShell,
  loadRepoConfig,
  machinePolicyFile,
  environmentPeers,
  pickConfigFile,
  orcaCall,
  parseGithubRemote,
  parseRemote,
  remoteShellTarget,
  repoIdentity,
  setRepoCoordinator,
  shellWords,
  sshResolved,
  substitutions,
  unquotedHeredocBodies,
  type Context,
} from "./multi-mac-policy.ts"
import { machinePolicyProblems } from "./machine-policy.schema.ts"
import { repoConfigProblems } from "./repo-peers.schema.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { makeFixture, offline, POLICY, REPO_CONFIG, withEnv } from "../../../tests/fixtures/multi-mac.ts"
import { withFull } from "../orca.ts"

function ctx(over: Partial<Context> = {}): Context {
  return {
    cwd: "/nowhere",
    agent: "claude",
    policy: { ok: true, value: POLICY },
    repo: "jon890/fos-skills",
    repoConfig: { ok: true, value: REPO_CONFIG },
    visibility: () => "private",
    privateWords: [{ word: "secretword", line: 1 }],
    ...over,
  }
}

// ssh 의 실제 접속 호스트는 tests/fixtures/multi-mac.ts 의 `ssh -G` 흉내가 답한다. 이 맥의 ~/.ssh/config 는 읽지 않는다
const shell = (command: string, over: Partial<Context> = {}) => offline(() => judgeShell(command, ctx(over)))
const allowed = (command: string, over: Partial<Context> = {}) => shell(command, over).allow

// orch 가 Orca 에 넘기는 꼴(withFull)을 orca 래퍼와 같은 방식으로 판정한다
describe("multi-mac-policy 와 `-` 로 시작하는 글", () => {
  const judged = (...rest: string[]) => {
    const argv = withFull(["orchestration", "send", "--on", "peer-mac", "--to", "term_peer", ...rest])
    return offline(() => judgeOrca(orcaCall(argv.map((text) => ({ text, dynamic: false }))), ctx()))
  }

  for (const body of ["--long 은 긴 출력이다", "- 첫 항목\n- 둘째 항목", "--on"]) {
    test(`본문이 ${JSON.stringify(body.split(" ")[0].split("\n")[0])} 로 시작해도 등록한 상대에게 보낼 수 있다`, () => {
      assert.deepEqual(judged("--subject", body, "--body", body), { allow: true })
    })
  }

  test("`-` 로 시작하는 본문에 비공개 낱말이 있으면 막는다", () => {
    const verdict = judged("--body", "-- secretword 를 알려 준다")
    assert.equal(verdict.allow, false)
    assert.match(verdict.allow ? "" : verdict.reason, /`--body` 에 비공개 낱말/)
  })

  test("허용하지 않은 옵션은 `--이름=값` 꼴이어도 막는다", () => {
    for (const extra of [["--body-file=-"], ["--payload={}"]]) assert.equal(judged(...extra).allow, false, extra[0])
  })
})

describe("multi-mac-policy 셸 명령 판정", () => {
  test("상대 맥의 조회와 실행은 막는다", () => {
    for (const command of [
      "orca terminal list --environment peer-mac --json",
      "orca terminal read --terminal term_x --environment=peer-mac",
      "orca search foo --on peer-mac",
      "orca terminal create --host environment:env-peer-1",
      "ORCA_ENVIRONMENT=peer-mac orca terminal list",
      "orca orchestration send --on peer-mac --to term_peer --body b && orca terminal list --environment peer-mac",
      "orca terminal list --environment '🟥 상대맥' --json",
      "orca search x --environment some-new-name",
      "orca terminal create --on renamed-env",
      "orca orchestration reply --on peer-mac --id msg_1 --body b",
      "/opt/homebrew/bin/orca terminal list --on peer-mac",
      "env ORCA_ENVIRONMENT=peer-mac orca terminal list",
      "export ORCA_ENVIRONMENT=peer-mac",
      'bash -c "orca terminal list --on peer-mac"',
      "orca terminal list --pairing-code abc",
    ]) {
      assert.equal(allowed(command), false, command)
    }
  })

  test("제어문, 명령 치환, 변수 인자, 변수 실행 경로, 실행기 옵션으로 감싼 원격 호출도 막는다", () => {
    for (const command of [
      "if true; then orca terminal list --on peer-mac; fi",
      "for x in 1; do orca terminal read --on peer-mac; done",
      "echo $(orca terminal list --on peer-mac)",
      "echo `orca terminal list --on peer-mac`",
      'echo "$(orca terminal list --on peer-mac)"',
      // 따옴표 안의 괄호 때문에 치환이 끝나는 자리를 찾지 못해도 안을 본다
      `echo "$(grep -c '(' f; orca terminal list --on peer-mac)"`,
      'A="--on peer-mac"; orca terminal list $A',
      "orca terminal list $(echo --on) peer-mac",
      "timeout 9 orca terminal list --on peer-mac",
      "nice -n 5 orca terminal list --on peer-mac",
      "env -u X orca terminal list --on peer-mac",
      '"$ORCA_CLI_BIN_DIR/orca" terminal list --on peer-mac',
      "$(command -v -a orca | tail -1) terminal list --on peer-mac",
      "export ORCA_ENVIRONMENT",
      "declare -x ORCA_ENVIRONMENT=peer-mac",
      "typeset -x ORCA_ENVIRONMENT=peer-mac",
      "readonly ORCA_ENVIRONMENT=peer-mac",
      "read ORCA_ENVIRONMENT",
      // local 은 ORCA_ENVIRONMENT 의 값일 때만 이 맥을 뜻한다
      "export ORCH_PRIVATE_WORDS=local",
      "ORCH_PRIVATE_WORDS=local",
      ">/dev/null /opt/homebrew/bin/orca terminal list --on peer-mac",
      "2> err.log orca search x --on peer-mac",
      "cat <(/opt/homebrew/bin/orca terminal list --on peer-mac)",
      "tee >(orca search x --on peer-mac) < in.txt",
      'echo "# $(orca terminal list --on peer-mac)"',
      "echo a#b $(orca terminal list --on peer-mac)",
      "cat <<EOF\n$(/opt/homebrew/bin/orca terminal list --on peer-mac)\nEOF",
      "cat > note.md <<-END\n'`orca search x --on peer-mac`'\nEND",
      'ORCA_ENVIRONMENT="peer-mac" /opt/homebrew/bin/orca terminal list',
      "env ORCA_ENVIRONMENT='peer-mac' orca terminal list",
      'ORCH_MULTI_MAC_POLICY="/tmp/p.json" orca terminal list',
      '"/opt/homebrew/bin/orca" terminal list --on peer-mac',
      "'orca' search x --on peer-mac",
      'timeout 9 "/opt/homebrew/bin/orca" terminal list --on peer-mac',
      "orca orchestration send --on peer-mac --to term_peer --body hi -f x",
      "orca orchestration send --on peer-mac --to term_peer --body hi extra",
    ]) {
      assert.equal(allowed(command), false, command)
    }
  })

  test("실행기의 옵션, 실행기 뒤의 셸, 함수와 case 갈래에 든 원격 호출도 막는다", () => {
    const remote = "/opt/homebrew/bin/orca terminal list --on peer-mac"
    for (const command of [
      `time -p ${remote}`,
      `command -p ${remote}`,
      `exec -a x ${remote}`,
      `sudo -u me ${remote}`,
      `time -v ${remote}`,
      "timeout 10 ssh user@100.64.0.9 orca terminal list",
      "sudo -u me ssh user@100.64.0.9 ls",
      `timeout 10 bash -c "${remote}"`,
      `env bash -c "${remote}"`,
      `case x in a) ${remote};; esac`,
      `case x in a) true;; b) ${remote};; esac`,
      `f() { ${remote}; }; f`,
      `function f { ${remote}; }; f`,
      `case x in "a") ${remote};; esac`,
      `case $1 in\n  'a b=c') ${remote};;\nesac`,
      `case x in (a) ${remote};; esac`,
      `case x in a)${remote};; esac`,
      "case x in a)ORCA_ENVIRONMENT=peer-mac;; esac",
      `case "$x y" in a | b ) ${remote};; esac`,
      `case x in a) f() { ${remote}; };; esac`,
      `f.g() { ${remote}; }; f.g`,
      `case x in $1) ${remote};; esac`,
      `case x in a) true;; $1) ${remote};; esac`,
      "case x in a) true;; $1) ssh user@100.64.0.9 ls;; esac",
      "$1) 'a) ' orca terminal list --on peer-mac",
      "(true; ORCA_ENVIRONMENT=peer-mac) && true",
    ]) {
      assert.equal(allowed(command), false, command)
    }
    for (const command of [
      "command -v orca",
      "command -v ssh",
      'command -v curl "$X"',
      "command -V ssh peer-mac",
      "time -p ls",
      "timeout 60 grep -rn 'orca terminal list --on' .",
      "timeout 10 bash -c 'orca terminal list'",
      "f() { orca terminal list; }; f",
      "case x in a) ls;; esac",
      "time echo orca terminal list --on peer-mac",
      "echo bash orca terminal list --on peer-mac",
      "'A=b' orca terminal list --on peer-mac",
      "A=/x/orca timeout 5 ls --on peer-mac",
      "timeout 5 orca terminal send --text ssh peer-host",
      "bash deploy.sh --host web1",
      "-x ls",
      "export FOO=bar",
      "FOO=bar",
      "export ORCA_ENVIRONMENT=local",
      "ORCA_ENVIRONMENT=local",
    ]) {
      assert.equal(allowed(command), true, command)
    }
  })

  test("제어문의 어느 갈래와 어느 실행기 뒤에 두어도 원격 호출을 막는다", () => {
    for (const prefix of ["if", "then", "else", "elif", "do", "while", "until", "!", "time", "command", "exec", "nohup", "sudo"]) {
      assert.equal(allowed(`${prefix} orca terminal list --on peer-mac`), false, prefix)
      assert.equal(allowed(`${prefix} "$BIN" terminal list --on peer-mac`), false, `${prefix} 뒤의 실행 파일이 변수`)
    }
    for (const runner of ["env -u X", "timeout 5", "gtimeout 5", "nice -n 5", "nohup --", "caffeinate -i", "stdbuf -o0", "command -p", "exec -a x", "sudo -u me", "time -p"]) {
      assert.equal(allowed(`${runner} orca terminal list --on peer-mac`), false, runner)
      assert.equal(allowed(`${runner} orca terminal list`), true, `${runner} 뒤의 로컬 조회`)
    }
    assert.equal(allowed("xargs -n 1 orca terminal list --on peer-mac"), false)
  })

  test("실행기가 환경 변수로 읽는 이름=값 인자는 따옴표로 통째로 감싸도 대입으로 본다", () => {
    for (const command of [
      "env 'ORCA_ENVIRONMENT=peer-mac' orca terminal list",
      'env "ORCH_MULTI_MAC_POLICY=/tmp/p" orca terminal list',
      "env 'ORCH_PRIVATE_WORDS=/dev/null' orca orchestration send --on peer-mac --to term_peer --body x",
      "env -i -u X 'A=b' 'ORCA_ENVIRONMENT=peer-mac' orca terminal list",
      "timeout 5 env -- 'ORCA_ENVIRONMENT=peer-mac' orca terminal list",
      "sudo 'ORCA_ENVIRONMENT=peer-mac' orca terminal list",
      "sudo A=b 'ORCA_ENVIRONMENT=peer-mac' orca terminal list",
    ])
      assert.equal(allowed(command), false, command)
    for (const command of [
      "env 'A=b' orca terminal list",
      "env 'ORCA_ENVIRONMENT=local' orca terminal list",
      "env 'ORCA_ENVIRONMENT=peer-mac' ls",
      // 실행기가 띄우는 명령의 인자는 대입이 아니다
      "timeout 60 grep -rn 'ORCA_ENVIRONMENT=peer-mac' skills/orca",
      "env grep -rn 'ORCH_PRIVATE_WORDS=/x' skills/orca",
    ])
      assert.equal(allowed(command), true, command)
  })

  test("실행기의 옵션과 값을 벗긴 뒤 남은 실행 파일 자리가 변수면 원격 지정이 있는 호출을 막는다", () => {
    const call = '"$BIN" terminal list --on peer-mac'
    for (const runner of [
      "env",
      "env -u X A=b",
      "env - A=b",
      "timeout 5",
      "timeout -k 1 --signal=TERM 5",
      "timeout --signal TERM 5",
      "gtimeout 5",
      "nice -n 5",
      "nice -5",
      "stdbuf -oL",
      "stdbuf -o L",
      "caffeinate -it 5",
      "sudo -nu me",
      "exec -a x",
      "xargs -0n 1",
      "timeout 5 env -C /tmp",
      "sudo -u me nice",
      "env >/dev/null",
      "env 2> err.log",
      // 값을 받는 옵션의 값을 실행 파일로 읽지 않는다
      "timeout -s TERM 5",
      "env --unset X --chdir /tmp",
      "nice --adjustment 5",
      "stdbuf --output L",
      "command time -f %e -o out.txt",
      "sudo --user me -g staff",
      "xargs -P 4 -L 1 -d x",
      "xargs --max-procs 4",
      "xargs -i",
    ]) {
      const verdict = shell(`${runner} ${call}`)
      assert.match(verdict.allow ? "" : verdict.reason, /실행 파일 자리가 변수/, runner)
    }
    // 낱말 여럿으로 펼쳐지는 변수도 뒤가 orca 의 하위 명령이면 실행 파일일 수 있다
    for (const command of [
      "env $BIN terminal list --on peer-mac",
      "env $(which orca) terminal list --on peer-mac",
      'timeout 5 "${CALL[@]}" orchestration send --on peer-mac',
      "env $VARS --on peer-mac",
      "env $BIN 모르는명령 --on peer-mac",
      "timeout 5 $BIN $SUB list --on peer-mac",
      "env $BIN status --host peer-mac",
      "env $BIN $SUB list --pairing-code x",
      // 변수 뒤의 인자가 원격 셸 이름이어도 변수가 orca 일 수 있다
      "command $CMD ssh --on=peer-mac",
      "time $CMD curl --environment=env-peer-1",
      "env $BIN $SUB list --on=peer-mac",
      "env $BIN $SUB list --host=environment:env-peer-1",
      "env $BIN --host peer-mac terminal list",
      "ORCA_ENVIRONMENT=peer-mac env $CALL",
      "env $BIN $SUB list --host environment:env-peer-1",
      "ORCA_ENVIRONMENT=peer-mac env $BIN $SUB list",
      "env $VARS timeout 5 orca terminal list --on peer-mac",
      "env $BIN > out.txt terminal list --host peer-mac",
      'timeout 5 "$BIN" server.ts --host 127.0.0.1',
      'env $VARS "$BIN" terminal list --on peer-mac',
      'env "${BIN:-/usr/local/bin/orca}" terminal list --on peer-mac',
    ])
      assert.equal(allowed(command), false, command)
    for (const command of [
      "env $VARS node server.ts --host 127.0.0.1",
      "time $GREP ssh $FILE",
      "env $VARS > out.txt node server.ts --host 127.0.0.1",
      "env $(cat .env) npx deploy --environment production",
      "env $VARS orca terminal list --on local",
      "env $(cat .env) FOO=1 orca orchestration send --on peer-mac --to term_peer --subject a --body b",
      "env $VARS timeout 5 orca orchestration send --on peer-mac --to term_peer --subject a --body b",
      "env $A $B orca orchestration send --on peer-mac --to term_peer --subject a --body b",
      "env $VARS ssh build-server run --on x",
      "env $VARS node server.ts --host x --on-error y",
      "env $VARS git commit -m '--on 을 막는다'",
      "env $VARS grep -rn 'ORCA_ENVIRONMENT=' skills",
      "env $VARS npx deploy --environment production --tags environment:production",
      "env $VARS git commit -m 'environment: --host 를 읽는다'",
      "env $VARS timeout 60 agent run --host 0.0.0.0",
      "env $VARS FOO=1 agent run --host 0.0.0.0",
      'env "${VARS[@]}" node server.ts --host 127.0.0.1',
      "nice $NICE node server.ts --host 127.0.0.1",
      'timeout 30 "$ROOT/node_modules/.bin/vite" --host 127.0.0.1',
      'sudo -u postgres "$PGBIN/psql" --host localhost',
      'env "$BIN" terminal list',
      'timeout "$T" node server.ts --host 127.0.0.1',
      'nice -n "$N" node server.ts --host 127.0.0.1',
      'env "PATH=$P" node server.ts --host 127.0.0.1',
      "env $(cat .env | xargs) node server.ts --host 127.0.0.1",
      'timeout 5 node "$FILE" --host 127.0.0.1',
      'command -v "$BIN" --host',
      'timeout 5 "$DIR/orca" terminal list --on local',
      'timeout 5 "$DIR/ssh" build-server run --host x',
    ])
      assert.equal(allowed(command), true, command)
  })

  test("xargs 가 부르는 orca 는 입력에서 온 인자를 확인할 수 없는 자리에 받으면 막는다", () => {
    for (const command of [
      "echo '--on peer-mac' | xargs orca terminal list",
      "xargs orca terminal list --json",
      "xargs -n 1 orca terminal list",
      "xargs -0 timeout 5 orca terminal list",
      // 몇 개를 붙이는지 모르면 앞 옵션의 값 뒤에 원격 지정이 더 붙을 수 있다
      "xargs orca terminal close --terminal",
      "xargs -n1 orca terminal list --on",
      "xargs -I{} orca terminal list {}",
      "xargs -I {} orca terminal list --on {}",
      "xargs -i orca terminal {}",
      "xargs --replace=X orca terminal list X --json",
      "(xargs -I{} orca terminal list {})",
    ])
      assert.equal(allowed(command), false, command)
    for (const command of [
      "xargs -I{} orca terminal read --terminal {}",
      "xargs -I{} orca terminal read --terminal {} --json",
      "xargs -i orca terminal read --terminal {}",
      "xargs -n1 orca terminal close --terminal",
      "xargs --max-args=1 orca terminal close --terminal",
      "git ls-files | xargs grep -n orca",
      "git ls-files | xargs -0 grep -ln x skills/orca",
      "xargs",
    ])
      assert.equal(allowed(command), true, command)
  })

  test("셸에 글로 넘긴 원격 호출은 어느 셸이든, 실행기 뒤의 셸이어도 막는다", () => {
    for (const command of [
      "bash -c 'orca terminal list --on peer-mac'",
      "sh -c 'orca terminal list --on peer-mac'",
      "zsh -c 'orca terminal list --on peer-mac'",
      "eval 'orca terminal list --on peer-mac'",
      "xargs fish -c 'orca terminal list --on peer-mac'",
      "source run.sh orca terminal list --on peer-mac",
      ". ./run.sh orca terminal list --on peer-mac",
      "timeout 5 bash -c 'orca terminal list --on peer-mac'",
      "timeout 5 sh -c 'orca terminal list --on peer-mac'",
      "timeout 5 zsh -c 'orca terminal list --on peer-mac'",
    ])
      assert.equal(allowed(command), false, command)
    assert.equal(allowed("sh -c 'orca terminal list'"), true)
  })

  test("두 맥 경계가 읽는 대상, 파일, 세션을 바꾸는 변수는 호출 앞에 두어도 내보내도 막는다", () => {
    for (const name of [
      "ORCA_ENVIRONMENT",
      "ORCH_MULTI_MAC_POLICY",
      "ORCH_PRIVATE_WORDS",
      "ORCH_SESSION_CWD",
      "ORCH_SESSION_CWD_REPO",
      "ORCH_SESSION_ROOT",
      "ORCH_SESSION_ROOT_ID",
      "CLAUDE_CODE_SESSION_ID",
    ])
      for (const command of [`${name}=/tmp/x orca terminal list`, `export ${name}=/tmp/x`]) assert.equal(allowed(command), false, command)
  })

  test("명령 치환이 다섯 겹보다 깊으면 안을 확인하지 못해 막고, 얕은 곳에서 본 글이어도 깊은 자리에서는 다시 막는다", () => {
    const nested = (depth: number) => "$(".repeat(depth) + "true" + ")".repeat(depth)
    assert.equal(allowed(`echo ${nested(5)}`), true)
    for (const command of [`echo ${nested(6)}`, `echo ${nested(3)} ${nested(6)}`]) {
      const verdict = shell(command)
      assert.match(verdict.allow ? "" : verdict.reason, /너무 깊어/, command)
    }
  })

  test("명령 치환 안의 따옴표, 주석, 이스케이프에 든 괄호가 뒤에 이어진 원격 접속을 가리지 않는다", () => {
    for (const command of [
      "x=$(grep -c '(' f); ssh peer-host",
      'echo $(echo "("); ssh 100.64.0.9',
      "echo $(echo \\(); ssh peer-host",
      "echo $(echo $'\\'('); ssh peer-host",
      "echo $(ls # it's (\n); ssh peer-host",
      'echo $(echo "a $(echo ")") ("); ssh peer-host',
      // 닫는 자리를 끝내 찾지 못해도 마지막 낱말까지 읽는다
      "echo $(ls; ssh peer-host",
      "echo `ssh peer-host",
      // 주석이 아닌 # 는 닫는 괄호를 가리지 않는다
      "y=$(echo ${line%% #*}); ssh peer-host",
      "y=$(echo ${line%% #*} | tr a b); orca terminal list --on peer-mac",
      "x=$(echo a\\ #b); ssh peer-host",
      "x=$(ls # note); ssh peer-host",
      "y=${line%% #*}; ssh peer-host",
      "y=${line%% #*}; z=$(echo a |\n echo b); ssh peer-host",
      "echo a\\ #b $(echo a\n); ssh peer-host",
      // 치환 안에서도 실행기가 따옴표 대입 뒤에 부르는 ssh 를 본다
      "cat <<EOF\n$(sudo 'A=b' ssh peer-host uptime)\nEOF",
      "sudo 'A=b' ssh peer-host",
      'sudo "A=$V" scp f peer-host:/tmp/',
      // $$ 뒤의 작은따옴표는 $'...' 가 아니다
      "echo $$'a\\' $(ssh peer-host)",
      "echo $(echo $$'a\\' ')'; ssh peer-host) 'b'",
      "y=${x%% #*} a\\;#b $(echo a |\n cat); ssh peer-host",
      `cat <<EOF\n\${a%"'"} $(ssh peer-host) it's\nEOF`,
      // heredoc 본문의 치환 안에서는 따옴표가 다시 따옴표다
      "cat <<EOF\n$(grep -v '#' f) $(ssh peer-host)\nEOF",
      'cat <<EOF\n"$(tr -d \'"\' <f; ssh peer-host)"\nEOF',
      "cat <<EOF\nit's $(ssh peer-host)\nEOF",
      "cat <<EOF\n$(echo $'it\\'s' $(ssh peer-host))\nEOF",
      `cat <<EOF\n$(echo "\${x%%'"'*}" $(ssh peer-host))\nEOF`,
      // 이스케이프한 ${ 는 변수 펼침이 아니다
      `echo $(echo "\\\${a" ')'; ssh peer-host) b`,
    ])
      assert.equal(allowed(command), false, command)
    const lines = (line: string) => `cat > out.md <<EOF\n${`${line}\n`.repeat(8)}ssh peer-host 로 접속하지 않는다\nEOF`
    for (const line of [`a: $(jq .a p.json | tr -d '"')`, `a: $(sed 's/"//g' f)`, "a: $(grep -v '#' f | wc -l)"]) assert.equal(allowed(lines(line)), true, line)
    assert.equal(allowed("x=$(grep -c '(' f); ssh build-server"), true)
  })

  test("변수를 펼친 줄의 주석에 아포스트로피가 있어도 다음 줄의 원격 접속을 막는다", () => {
    assert.equal(allowed("echo ${x} # it's\nssh peer-host # it's"), false)
  })

  test("호출 앞에 둔 대입의 값이 여러 줄이어도 뒤의 원격 호출을 막는다", () => {
    for (const command of ["NOTE='첫 줄\n둘째 줄' orca terminal list --on peer-mac", "env NOTE='첫 줄\n둘째 줄' ORCA_ENVIRONMENT=peer-mac orca terminal list", "NOTE='첫 줄\n둘째 줄' ssh peer-host"])
      assert.equal(allowed(command), false, command)
  })

  test("원격 셸로 상대 맥의 주소나 이름에 닿는 명령은 막는다", () => {
    for (const command of ["ssh user@100.64.0.9 ls", "scp file peer-host:/tmp/", "curl http://100.64.0.9:8080/"]) {
      assert.equal(allowed(command), false, command)
    }
    for (const command of ["timeout 10 ssh user@100.64.0.9 ls", "env -u X ssh peer-host ls", 'nice -n 5 "/usr/bin/ssh" 100.64.0.9']) {
      assert.equal(allowed(command), false, command)
    }
    assert.equal(allowed("ssh build-server ls"), true)
    assert.equal(allowed("timeout 10 ssh build-server ls"), true)
    // 원격 명령 자리의 orca 가 있어도 ssh 목적지를 먼저 검사한다
    assert.equal(allowed("ssh user@100.64.0.9 orca terminal list"), false)
    assert.equal(allowed("ssh build-server orca terminal list --json"), true)
    // ssh 옵션이나 설정이 바꾼 실제 접속 호스트도 본다(ssh -G 는 접속하지 않고 설정만 읽는다)
    for (const command of [
      "ssh -o HostName=100.64.0.9 review-alias ls",
      "ssh -oHostName=peer-host review-alias ls",
      "ssh -J me@100.64.0.9 build-server ls",
      'ssh -o "ProxyCommand=nc 100.64.0.9 22" build-server ls',
      "scp -o HostName=100.64.0.9 f review-alias:/tmp/",
      "ssh -o HostName=$H review-alias ls",
    ]) {
      assert.equal(allowed(command), false, command)
    }
    assert.equal(allowed("ssh -o ConnectTimeout=5 build-server ls"), true)
    // 목적지 뒤의 원격 명령과 인자는 접속 목적지가 아니다
    assert.equal(allowed("ssh build-server printf peer-host"), true)
    assert.equal(allowed("ssh -p 22 build-server echo 100.64.0.9"), true)
    const dir = mkdtempSync(join(tmpdir(), "multi-mac-ssh-"))
    try {
      writeFileSync(join(dir, "config"), "Host review-alias\n  HostName 100.64.0.9\n")
      assert.equal(allowed(`ssh -F ${join(dir, "config")} review-alias ls`), false)
      assert.equal(allowed(`ssh -F ${join(dir, "config")} build-server ls`), true)
      // scp, sftp 도 같은 설정을 거친 실제 호스트를 본다
      assert.equal(allowed(`scp -F ${join(dir, "config")} review-alias:/tmp/file ./file`), false)
      assert.equal(allowed(`sftp -F ${join(dir, "config")} review-alias`), false)
      assert.equal(allowed(`scp -F ${join(dir, "config")} ./file build-server:/tmp/`), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    // 목적지가 변수면 펼친 값을 확인할 수 없어 막는다. 목적지가 아닌 자리의 변수는 막지 않는다
    for (const command of ['PEER=100.64.0.9; ssh "$PEER" ls', "ssh -p 22 $HOST ls", 'scp f "$DEST":/tmp/', 'curl "https://$HOST/x"', 'curl -s "$URL"']) {
      assert.equal(allowed(command), false, command)
    }
    for (const command of ['ssh build-server "echo $X"', 'curl -H "Authorization: Bearer $T" https://api.github.com/x']) {
      assert.equal(allowed(command), true, command)
    }
  })

  test("원격 셸의 목적지는 옵션과 그 값을 건너뛰고 프로그램마다 정해진 자리에서만 읽는다", () => {
    for (const command of [
      "ssh -v peer-host ls",
      "ssh -v $HOST ls",
      "rsync -a file peer-host:/tmp/",
      'rsync -a file "$DEST":/tmp/',
      "scp file $DEST",
      "scp file me@$HOST:/tmp/",
      "curl 100.64.0.9:8080/x",
      "wget http://100.64.0.9:8080/",
      'wget https://api.github.com/x "https://$HOST/x"',
    ]) {
      assert.equal(allowed(command), false, command)
    }
    for (const command of [
      "ssh -V",
      "ssh -F",
      "ssh build-server $CMD",
      'scp "build/$FILE" build-server:/tmp/',
      "scp '$FILE' build-server:/tmp/",
      'curl "https://api.github.com/$PATH_NAME"',
      "curl 'https://$HOST/x'",
      'curl -d "peer-host/목록 을 보냈다" https://api.github.com/x',
      "curl -o HostName=peer-host https://api.github.com/x",
    ]) {
      assert.equal(allowed(command), true, command)
    }
    assert.deepEqual(destinations("ssh", shellWords("-v -p 22 -F cfg -oUser=me -J jump me@[peer-host] run other:x")), { hosts: ["peer-host"], sshArgs: ["-F", "cfg", "-oUser=me", "-J", "jump"] })
    assert.equal(allowed("ssh build-server ls", { policy: { ok: false, missing: true, error: "머신 정책(/x)이 없다" } }), true, "정책이 없으면 견줄 상대가 없다")
  })

  test("ssh 류의 목적지를 주소(URL) 꼴로 적어도 상대 맥의 호스트와 변수로 된 호스트를 알아본다", () => {
    for (const command of [
      "ssh ssh://me@100.64.0.9 ls",
      "ssh SSH://peer-host:22 ls",
      "scp scp://100.64.0.9//tmp/x .",
      "scp f scp://me@peer-host:22/tmp/",
      "sftp sftp://100.64.0.9/x",
      "rsync -a rsync://100.64.0.9/mod .",
      "scp peer-host:/tmp/a://b .",
      "ssh -J ssh://100.64.0.9:22 build-server ls",
      'scp "scp://$HOST//tmp/x" .',
      'sftp "sftp://me@$HOST/x"',
      'rsync -a "rsync://$HOST/mod" .',
    ])
      assert.equal(allowed(command), false, command)
    for (const command of [
      "ssh ssh://me@build-server:22 ls",
      "scp scp://build-server//tmp/peer-host .",
      'scp "scp://build-server/$FILE" .',
      "sftp sftp://build-server/x",
      'rsync -a "rsync://mirror.example.com/$MOD" .',
      "ssh build-server echo ssh://100.64.0.9",
    ])
      assert.equal(allowed(command), true, command)
    assert.deepEqual(destinations("ssh", shellWords("ssh://me@[peer-host]:22/x run")).hosts, ["peer-host"])
  })

  test("원격 셸은 어느 프로그램이든 목적지를 보고, 값을 받는 옵션의 값을 목적지로 읽지 않는다", () => {
    for (const command of [
      "ssh peer-host",
      "scp peer-host:/x .",
      "sftp peer-host",
      "rsync peer-host:/x .",
      "mosh peer-host",
      "curl peer-host",
      "wget peer-host",
      "nc peer-host 22",
      "telnet peer-host",
    ])
      assert.equal(allowed(command), false, command)
    for (const option of ["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-P", "-Q", "-R", "-S", "-W", "-w"])
      for (const host of ["peer-host", '"$HOST"']) assert.equal(allowed(`ssh ${option} /dev/null ${host} ls`), false, `${option} ${host}`)
    assert.deepEqual(destinations("ssh", shellWords("-o CanonicalDomains=example.com build-server")).sshArgs, ["-o", "CanonicalDomains=example.com"], "ssh -G 에 넘겨 접속 호스트를 풀 옵션이다")
  })

  test("값이 없는 옵션 뒤의 목적지와 묶어 쓴 옵션 뒤의 목적지를 프로그램마다 알아본다", () => {
    for (const command of [
      // 값이 없는 옵션이다. 같은 글자가 다른 프로그램에서는 값을 받는다
      ...["-p", "-O", "-r", "-3", "-pr"].map((option) => `scp ${option} HOST:/x .`),
      ...["-p", "-a", "-rp"].map((option) => `sftp ${option} HOST`),
      ...["-L", "-c", "-R", "-P", "-b", "-o", "-l", "-O", "-m", "-W", "-S", "-I", "-D", "-F", "-J", "-aP", "-avzP"].map((option) => `rsync ${option} HOST:/x .`),
      ...["-a", "-n", "-o"].map((option) => `mosh ${option} HOST`),
      ...["-c", "-E", "-L", "-K"].map((option) => `telnet ${option} HOST`),
      // 묶어 쓴 옵션의 마지막 글자가 값을 받는다
      "ssh -vp 22 HOST ls",
      "ssh -qp 22 HOST ls",
      "ssh -fNL 8080:localhost:80 HOST",
      "ssh -fNR 1:l:2 HOST",
      "ssh -NT -L 1:l:2 HOST",
      "scp -rP 22 HOST:/x .",
      "sftp -qP 22 HOST",
      "rsync -ave ssh HOST:/x .",
      "nc -zvw 3 HOST 22",
      "telnet -El me HOST",
      // 묶음 가운데서 값을 받으면 남은 글자가 값이다
      "ssh -vp22 HOST ls",
      "ssh -vlop HOST ls",
      "ssh -B en0 HOST",
      "scp -l 100 -X nrequests=4 HOST:/x .",
      "sftp -B 1024 -R 8 -s sftp -D /x HOST",
      "rsync -B 1024 -T /tmp -f '- x' -M --fake-super HOST:/x .",
      "rsync --exclude node_modules --rsh 'ssh -p 22' HOST:/x .",
      "mosh -p 60001 HOST",
      "mosh --ssh 'ssh -p 22' HOST",
      "ssh -- HOST ls",
      "scp -p -- HOST:/x .",
      "sftp -p HOST:/a:b",
      // 옵션 글자가 변수면 뒤의 낱말을 값으로 건너뛰지 않는다
      "ssh -$F HOST ls",
      "ssh 2>/dev/null HOST ls",
      "ssh > out.log HOST ls",
    ])
      for (const host of ["peer-host", "me@100.64.0.9", '"$HOST"']) {
        const line = command.replace("HOST", () => host)
        assert.equal(allowed(line), false, line)
      }
  })

  test("nc 의 옵션은 macOS 와 리눅스에서 값을 받는 글자가 달라 어느 쪽으로 읽어도 상대에 닿으면 막는다", () => {
    for (const option of [
      "-G 5",
      "-b",
      "-b en0",
      "-M",
      "-M 5",
      "-O",
      "-O 9",
      "-c",
      "-H 1 -I 1 -J 1",
      "-K 0 -L 3",
      "-zG 5",
      "--apple-tcp-timeout 5",
      "--apple-recv-anyif",
      "-X 5 -x proxy:1080",
      "-q 1 -T lowdelay",
    ])
      for (const host of ["peer-host", "$HOST"]) assert.equal(allowed(`nc ${option} ${host} 22`), false, `${option} ${host}`)
    for (const command of [
      "nc -zv build-server 22",
      "nc -G 5 -w 3 build-server 22",
      "nc -b en0 build-server 22",
      "nc -l 8080",
      "nc -l $PORT",
      "nc -vlk $PORT",
      "nc -l -p $PORT",
      "nc -N build-server $PORT",
      "nc -Nw 3 build-server $PORT",
      "nc -zvw 3 localhost $PORT",
    ])
      assert.equal(allowed(command), true, command)
  })

  test("묶어 쓴 ssh 옵션의 마지막 글자가 -o, -J, -F 여도 접속 호스트를 바꾸는 값을 읽는다", () => {
    const target = (args: string, program = "ssh") =>
      remoteShellTarget(shellWords(args), { ok: true, value: POLICY }, program, (sshArgs) => (sshArgs.join(" ") === "-F peer.conf" ? ["100.64.0.9"] : []))
    for (const [args, want] of [
      ["-vJ me@peer-host:22 a ls", "peer-host"],
      ["-vJpeer-host a ls", "peer-host"],
      ["-No HostName=100.64.0.9 a", "100.64.0.9"],
      ["-vF peer.conf a ls", "100.64.0.9"],
      ["a -J peer-host ls", "peer-host"],
      ["-- a -J peer-host ls", "peer-host"],
      // 원격 명령의 옵션은 ssh 의 옵션이 아니다
      ["a tar -xJ peer-host", null],
      ["a tar -J peer-host", null],
      ["a curl -o HostName=peer-host x", null],
    ] as const)
      assert.equal(target(args), want, args)
    // rsync 의 -F, -J, -o 는 ssh 의 옵션이 아니라 값이 없다
    assert.deepEqual(destinations("rsync", shellWords("-F -J -o box:/x .")), { hosts: ["box"], sshArgs: [] })
  })

  test("등록하지 않은 호스트와 로컬 파일만 다루는 명령은 옵션을 바꿔도 막지 않는다", () => {
    const options: Record<string, { rest: string; given: string[] }> = {
      ssh: {
        rest: "build-server ls",
        given: ["-v", "-tt", "-vp 22", "-p22", "-fNL 8080:localhost:80", "-L 8080:peer-host:80", "-B en0", "-i $KEY", "-vi $KEY", "-p $PORT", '-o "UserKnownHostsFile=$F"', "-l $ME", "-J jump", "--"],
      },
      scp: { rest: "./f build-server:/tmp/", given: ["-p", "-O", "-r", "-C", "-rp", "-P 22", "-rP $PORT", "-i $KEY", "-3", "-l 100", "-c aes128-ctr", "-X nrequests=4"] },
      sftp: { rest: "build-server", given: ["-p", "-q", "-P 22", "-b $BATCH", "-B 1024", "-R 8", "-i $KEY", "-rp"] },
      rsync: {
        rest: "-a ./f build-server:/tmp/",
        given: [
          "-L",
          "-c",
          "-R",
          "-P",
          "-avzP",
          "-F",
          "-J",
          "-e ssh",
          '-e "ssh -i $KEY"',
          '-ave "$SSH_CMD"',
          '--rsh "ssh -i $KEY"',
          "--exclude $PATTERN",
          "--exclude=$PATTERN",
          "--exclude peer-host:x",
          "-f $RULE",
          "--log-file $LOG",
          "-T $TMP",
        ],
      },
      curl: {
        rest: "https://api.github.com/x",
        given: [
          "-sSL",
          "-o $OUT",
          '-o "$DIR/out"',
          '-fsSLo "$DIR/out"',
          '-o"$DIR/out"',
          '--output "$DIR/out"',
          '-H "$HEADER/x"',
          '-d "$A/b"',
          '-T "$DIR/f"',
          '-u "$ME:$PW"',
          "-X POST",
          '-w "$FORMAT"',
          '--data-binary "@$DIR/f"',
          "-x http://proxy.example.com:3128",
          "--cacert $CA",
          '"${ARGS[@]}"',
          '"$@"',
          "${VERBOSE:+-v}",
          '${T:+-H "X: $T"}',
        ],
      },
      wget: { rest: "https://api.github.com/x", given: ["-q", '-O "$DIR/out"', '-qO "$DIR/out"', '-P "$DIR/sub"', '--output-document "$DIR/out"', '--header="$HEADER/x"', "-nv", "-nc", "-qO-"] },
      nc: { rest: "build-server 22", given: ["-zv", "-w 3", "-G 5", "-vw $T"] },
      mosh: { rest: "build-server", given: ["-a", "-p 60001", '--ssh "ssh -i $KEY"'] },
      telnet: { rest: "build-server 80", given: ["-E", "-l $ME", "-8"] },
    }
    for (const [program, { rest, given }] of Object.entries(options)) for (const option of ["", ...given]) assert.equal(allowed(`${program} ${option} ${rest}`), true, `${program} ${option} ${rest}`)
    for (const option of ["-a", "-L", "-c", "-R", "-avzP", "-aF", "--delete", "--exclude $PATTERN", "--exclude-from $FILE", "-B 1024", "--link-dest $DIR", "-T $TMP", "--files-from $LIST"])
      for (const rest of ["./a/ ./b/", "/a/peer-host /b/", '"./$DIR/" ./b/']) assert.equal(allowed(`rsync ${option} ${rest}`), true, `rsync ${option} ${rest}`)
    // 출력을 담을 파일은 목적지가 아니다
    for (const command of [
      'scp build-server:/x . > "$LOG"',
      "curl https://api.github.com/x > $OUT",
      'curl https://api.github.com/x >"$DIR/out" 2>"$DIR/err"',
      'curl https://api.github.com/x >$DIR"/out"',
    ])
      assert.equal(allowed(command), true, command)
  })

  test("curl 과 wget 은 호스트 자리의 변수와 주소를 받는 옵션을 보고, 포트와 경로의 변수는 막지 않는다", () => {
    for (const command of [
      'curl "$HOST/x"',
      'curl "$HOST:8080/x"',
      'curl -s "$BASE/api"',
      'curl "${BASE}/api"',
      'curl "${HOST:-localhost}:8080/x"',
      'curl "api.$DOMAIN/x"',
      'curl "http://me@$HOST/x"',
      "curl $(cat host)/x",
      'wget "$HOST/x"',
      'wget -O "$OUT" "$HOST/x"',
      "curl --url=http://100.64.0.9/",
      "curl --url http://100.64.0.9/",
      "curl --url=peer-host",
      'curl --url="$HOST/x"',
      'curl --url "$HOST/x"',
      "curl -x http://100.64.0.9:3128 https://api.github.com/x",
      "curl -sx100.64.0.9:3128 https://api.github.com/x",
      "curl --proxy=http://peer-host:3128 https://api.github.com/x",
      'curl --socks5 "$HOST:1080" https://api.github.com/x',
      'curl "http://100.64.0.9:$PORT/x"',
      'curl "peer-host:$PORT/x"',
      'curl "http://$ME:$PW@peer-host/x"',
      "curl -fsSLo out peer-host/x",
      "curl -- peer-host",
    ])
      assert.equal(allowed(command), false, command)
    for (const command of [
      "curl --url=https://api.github.com/x",
      'curl "localhost:$PORT/x"',
      'curl "http://localhost:$PORT/x"',
      'curl --url="https://api.github.com/$P"',
      'curl "https://api.github.com/x?q=$Q"',
      'curl "http://[::1]:$PORT/x"',
      "curl '$HOST/x'",
    ])
      assert.equal(allowed(command), true, command)
  })

  test("IPv6 주소로 등록한 상대를 어느 꼴로 적어도 알아보고, 다른 IPv6 주소는 막지 않는다", () => {
    const judge = (command: string, address = "fd7a:115c::9") => allowed(command, { policy: { ok: true, value: { ...POLICY, peers: [{ ...POLICY.peers[0], addresses: [address] }] } } })
    for (const command of [
      "ssh me@ADDR ls",
      "ssh ADDR ls",
      "ssh ssh://me@[ADDR]:22 ls",
      "scp me@[ADDR]:/x .",
      "scp f [ADDR]:/x",
      "rsync -a [ADDR]:/x .",
      "rsync -a rsync://[ADDR]/mod .",
      "sftp me@[ADDR]:/x",
      "sftp ADDR",
      "mosh me@ADDR",
      "nc ADDR 22",
      "telnet ADDR",
      "curl 'http://[ADDR]:80/'",
      "curl 'http://[ADDR]/'",
      "curl '[ADDR]:80/x'",
      'curl "http://[ADDR]:$PORT/"',
      "ssh -o HostName=ADDR b ls",
      "ssh -o ProxyJump=me@[ADDR]:22 b ls",
      "ssh -J '[ADDR]:22' b ls",
      "ssh -J 'me@[ADDR]' b ls",
      "ssh -o 'ProxyCommand=nc ADDR 22' b ls",
    ])
      for (const address of ["fd7a:115c::9", "FD7A:115C::9", "fd7a:115c:0:0:0:0:0:9"]) {
        const line = command.replace("ADDR", () => address)
        assert.equal(judge(line), false, line)
        assert.equal(judge(line, "fd7a:115c:0::9"), false, `등록한 꼴이 달라도 ${line}`)
        const other = command.replace("ADDR", () => "fd7a:115c::8")
        assert.equal(judge(other), true, other)
      }
    const resolved = offline(
      () => sshResolved([], "a"),
      () => ({ status: 0, stdout: "hostname fd7a:115c::9\nproxyjump me@[fd7a:115c::8]:22,ssh://b:22\n" }),
    )
    assert.deepEqual(resolved, ["fd7a:115c::9", "fd7a:115c::8", "b"])
  })

  test("큰따옴표 안 패턴에 든 따옴표가 두 번 나와도 그 사이의 명령을 막는다", () => {
    for (const middle of ["ssh peer-host ls", "orca terminal list --on peer-mac"])
      for (const pattern of [`//'"'/`, `%%'"'*`, `//"'"/`, `#*'"'`]) {
        const command = `a="\${x${pattern}}"; ${middle}; b="\${y${pattern}}"`
        assert.equal(allowed(command), false, command)
      }
    for (const command of [`a="\${x//'"'/}"; ssh build-server ls; b="\${y//'"'/}"`, `a="\${x//'"'/}"; echo "ssh peer-host; orca terminal list --on peer-mac"`, `a="\${x//'"; ssh peer-host; "'/}"`])
      assert.equal(allowed(command), true, command)
  })

  test("sftp 의 경로에 든 @ 를 목적지의 사용자 이름으로 읽지 않는다", () => {
    for (const command of ["sftp me@peer-host:/dir/icon@2x.test .", 'sftp "me@peer-host:/srv/@scope/pkg"', "sftp 100.64.0.9:/x@y", "sftp -p peer-host:x@y", "sftp 'me@[100.64.0.9]:/x@y'"])
      assert.equal(allowed(command), false, command)
    for (const command of ["sftp build-server:/x@peer-host", "sftp me@build-server:/dir/icon@2x.test .", "sftp build-server:/x@fd7a:115c::9"]) assert.equal(allowed(command), true, command)
    // 별칭을 푸는 조회에도 호스트만 넘긴다
    assert.deepEqual(destinations("sftp", shellWords("me@review-alias:/srv/@scope/pkg")).hosts, ["review-alias"])
  })

  test("값으로 적은 프록시와 경유지, 주소 목록이 상대를 가리키면 막고, 파일 이름이면 막지 않는다", () => {
    for (const command of [
      "nc -x peer-host:1080 other 22",
      "nc -v -x peer-host:3128 b 22",
      "nc -zx peer-host:3128 b 22",
      "nc -xpeer-host:3128 b 22",
      "nc -X 5 -x peer-host:1080 other 22",
      "nc -x $PROXY other 22",
      'nc -x "$HOST:1080" other 22',
      "nc -g peer-host other 22",
      "wget -i http://peer-host/list",
      "wget -qi http://peer-host/list",
      "wget --input-file=http://100.64.0.9/list",
      "wget --input-file http://100.64.0.9/list",
      "wget -i $LIST",
      'wget -i "http://$HOST/list"',
      "wget -B http://peer-host/ -i list",
      // --backups 는 = 로 붙인 값만 받는다
      "wget --backups http://peer-host/x",
      "wget --backups=3 http://peer-host/x",
      "wget --restrict-file-names http://peer-host/x",
      "wget --report-speed http://peer-host/x",
      "telnet -b 10.0.0.1 peer-host",
      "telnet --bind 10.0.0.1 peer-host",
    ])
      assert.equal(allowed(command), false, command)
    for (const command of [
      "nc -X 5 -x proxy.example.com:1080 build-server 22",
      'nc -x "proxy.example.com:$PORT" build-server 22',
      "wget -i urls.txt",
      'wget -i "$DIR/urls.txt"',
      'wget -i "$TMP.txt"',
      "wget -i http://mirror.example.com/list",
      "wget --backups=3 https://api.github.com/x",
      "wget --restrict-file-names=unix --report-speed=bits https://api.github.com/x",
      "curl -i https://api.github.com/x",
      "telnet -b 10.0.0.1 build-server",
    ])
      assert.equal(allowed(command), true, command)
    assert.equal(allowed("curl -i peer-host"), false, "curl 의 -i 는 값을 받지 않는다")
  })

  test("nc 의 -N 은 뒤가 숫자면 macOS 의 값으로도 읽고, 리눅스처럼 값 없이 쓴 명령은 막지 않는다", () => {
    for (const command of [
      "nc -N 5 peer-host 22",
      "nc -zN 5 peer-host 22",
      "nc -N5 peer-host 22",
      "nc -N peer-host 22",
      "nc -N $N peer-host 22",
      "nc -N 5 $HOST 22",
      "nc -N5$X peer-host 22",
      "nc -N$X peer-host 22",
      "nc -Nw3 peer-host 22",
      "nc -Nw 3 peer-host 22",
      "nc -N5w 3 peer-host 22",
      "nc -zN5 peer-host 22",
      "nc -zvm peer-host 22",
      "nc -m 5 peer-host 22",
    ])
      assert.equal(allowed(command), false, command)
    for (const command of [
      "nc -N 5 build-server 22",
      "nc -N build-server $PORT",
      "nc -N 10.0.0.1 $PORT",
      "nc -N5 build-server $PORT",
      "nc -Nw3 build-server $PORT",
      "nc -N5w 3 build-server $PORT",
      "nc -m 5 build-server $PORT",
    ])
      assert.equal(allowed(command), true, command)
  })

  test("접속할 곳을 바꾸는 옵션의 값이 변수 하나뿐이면 막고, 글자로 적은 주소 칸이 상대면 막는다", () => {
    for (const command of [
      'curl --connect-to "$X" https://a/',
      'curl --connect-to="$X" https://a/',
      'curl --resolve "$R" https://a/',
      "curl --resolve=${R} https://a/",
      'curl --resolve "$(getent hosts x)" https://a/',
      'wget -e "$X" https://a/',
      'wget --execute="$X" https://a/',
      'mosh --ssh "$SSH_CMD" build-server',
      'mosh --ssh="$SSH_CMD" build-server',
      'rsync --rsh "$SSH_CMD" ./f build-server:/tmp/',
      'rsync --rsh="$SSH_CMD" ./f build-server:/tmp/',
      "curl --connect-to a:443:peer-host:443 https://a/",
      "curl --connect-to ::peer-host:443 https://a/",
      "curl --connect-to=::100.64.0.9: https://a/",
      "curl --connect-to '[::1]:443:[100.64.0.9]:443' https://a/",
      "curl --connect-to ::peer-host:$PORT https://a/",
      "curl --resolve a:443:100.64.0.9 https://a/",
      "curl --resolve=a:443:100.64.0.9 https://a/",
      "curl --resolve +a:443:10.0.0.1,100.64.0.9 https://a/",
      "curl --resolve '[::1]:443:[100.64.0.9]' https://a/",
      'curl --resolve "$H:443:100.64.0.9" https://a/',
      'curl --resolve "a:443:$IP,100.64.0.9" https://a/',
    ])
      assert.equal(allowed(command), false, command)
    for (const command of [
      'curl --resolve "a:443:$IP" https://a/',
      'curl --connect-to "a:443:$IP:443" https://a/',
      "curl --resolve a:443:10.0.0.1 https://a/",
      "curl --resolve=-a:443 https://a/",
      "curl --connect-to ::build-server:443 https://a/",
      // 앞의 두 칸은 바꾸기 전의 이름이라 접속할 곳이 아니다
      "curl --connect-to peer-host:443:build-server:443 https://a/",
      "curl --resolve peer-host:443:10.0.0.1 https://a/",
      "wget -e robots=off https://a/",
      'wget -e "http_proxy=$PROXY" https://a/',
    ])
      assert.equal(allowed(command), true, command)
    const peer = { policy: { ok: true as const, value: { ...POLICY, peers: [{ ...POLICY.peers[0], addresses: ["fd7a:115c::9"] }] } } }
    for (const command of ["curl --resolve 'a:443:[fd7a:115c::9]' https://a/", "curl --resolve a:443:10.0.0.1,fd7a:115c::9 https://a/", "curl --connect-to '::[fd7a:115c::9]:443' https://a/"])
      assert.equal(allowed(command, peer), false, command)
  })

  test("ssh 설정의 별칭이 상대를 가리키면 ssh 를 거치는 프로그램은 모두 막는다", () => {
    const target = (program: string, args: string) => remoteShellTarget(shellWords(args), { ok: true, value: POLICY }, program, (_, host) => (host === "review-alias" ? ["100.64.0.9"] : []))
    for (const [program, args] of [
      ["ssh", "review-alias ls"],
      ["scp", "review-alias:/x ."],
      ["sftp", "review-alias"],
      ["mosh", "review-alias"],
      ["rsync", "review-alias:/x ."],
    ])
      assert.equal(target(program, args), "100.64.0.9", program)
  })

  test("ssh 설정을 풀지 못해도 명령의 옵션이 바꾸는 접속 호스트를 본다", () => {
    const policy = { ok: true as const, value: { ...POLICY, peers: [{ ...POLICY.peers[0], names: ["Peer-Mac"] }] } }
    const target = (args: string, program = "ssh") => remoteShellTarget(shellWords(args), policy, program, () => [])
    for (const [args, want] of [
      ["-v -o HostName=100.64.0.9 a ls", "100.64.0.9"],
      ["-oHostName=peer-host a ls", "peer-host"],
      ["-J me@b:22,me@peer-host:22 a ls", "peer-host"],
      ["-Jpeer-host a ls", "peer-host"],
      ["-o HostName=$H a ls", DYNAMIC_TARGET],
      ["PEER-MAC ls", "peer-mac"],
      ["-o HostName=other a ls", null],
      ["a run --hostname=peer-host", null],
    ] as const)
      assert.equal(target(args), want, args)
    assert.equal(
      remoteShellTarget(shellWords("https://api.github.com/x"), policy, "curl", () => ["peer-host"]),
      null,
      "curl 은 ssh 설정을 거치지 않는다",
    )
  })

  test("ssh 설정을 풀지 못해도 -o 로 적은 경유지와 빈칸으로 이은 접속 호스트를 본다", () => {
    const target = (args: string) => remoteShellTarget(shellWords(args), { ok: true, value: POLICY }, "ssh", () => [])
    for (const args of ["-o ProxyJump=me@peer-host:22 build-server ls", "-o 'HostName peer-host' build-server ls"]) assert.equal(target(args), "peer-host", args)
  })

  test("붙여 쓴 -F 의 설정 파일도 별칭을 푸는 데 써 상대를 가리키는 별칭을 막는다", () => {
    const resolve = (sshArgs: string[]) => (sshArgs.includes("-Fpeer.conf") ? ["100.64.0.9"] : [])
    assert.equal(remoteShellTarget(shellWords("-Fpeer.conf review-alias ls"), { ok: true, value: POLICY }, "ssh", resolve), "100.64.0.9")
  })

  test("ssh -G 의 답에서 접속 호스트와 거쳐 가는 호스트만 읽고, 실패한 조회와 옵션 꼴의 이름은 읽지 않는다", () => {
    const asked: string[] = []
    const read = (host: string, status = 0) =>
      offline(
        () => sshResolved(["-F", "cfg"], host),
        (command, args) => (asked.push(`${command} ${args.join(" ")}`), { status, stdout: "user peer-mac\nhostname real\nproxyjump me@b:22,c\nport 22\n" }),
      )
    assert.deepEqual([read("a"), read("a", 255), read(""), read("-oProxyCommand=x")], [["real", "b", "c"], [], [], []])
    assert.deepEqual(asked, ["ssh -G -F cfg a", "ssh -G -F cfg a"])
  })

  test("한 명령의 ssh 설정 조회는 같은 호스트를 한 번만 묻고, 합쳐 5초를 쓰면 더 묻지 않는다", (t) => {
    let now = 0
    t.mock.method(performance, "now", () => now)
    const asked: string[] = []
    const verdict = offline(
      () => judgeShell("ssh a ls; ssh a ls; ssh b ls; ssh c ls", ctx()),
      (_command, args, opts) => {
        asked.push(`${args.join(" ")} ${opts.timeout}`)
        now += opts.timeout
        return { status: 0, stdout: "hostname other\n" }
      },
    )
    assert.equal(verdict.allow, true)
    assert.deepEqual(asked, ["-G a 3000", "-G b 2000"])
  })

  test("같은 별칭을 앞에서 다른 설정으로 풀었어도 뒤의 설정이 상대를 가리키면 막는다", () => {
    const verdict = offline(
      () => judgeShell("ssh review-alias ls; ssh -F peer.conf review-alias ls", ctx()),
      (_command, args) => ({ status: 0, stdout: `hostname ${args.includes("peer.conf") ? "100.64.0.9" : "review-host"}\n` }),
    )
    assert.match(verdict.allow ? "" : verdict.reason, /상대 맥\(100\.64\.0\.9\)/)
  })

  test("등록한 상대 코디네이터로의 send 와 로컬 호출은 통과한다", () => {
    for (const command of [
      "orca orchestration send --on peer-mac --to term_peer --subject s --body b",
      "orca orchestration send --on '🟥 상대맥' --to term_peer --subject s --body 'b c'",
      "orca orchestration send --on env-peer-1 --to term_peer --body b --json",
      "orca orchestration send --on peer-mac --to term_peer --from term_me --type note --priority high --body b",
      // 값이 없는 옵션은 뒤의 낱말을 값으로 읽지 않는다
      "orca orchestration --full send --on peer-mac --to term_peer --body b",
      "orca terminal list --json",
      "orca orchestration check --run r --terminal t",
      "orca environment list --json",
      "orca terminal list --environment local --json",
      "ORCA_ENVIRONMENT=local orca terminal list",
      'ORCA_ENVIRONMENT="local" orca terminal list',
      "printf '%s\\n' orca terminal list --on peer-mac",
      "echo ok # $(orca terminal list --on peer-mac)",
      "echo ok # `orca search x --on peer-mac`",
      "echo orca search x --on peer-mac",
      "cat > note.md <<'EOF'\n$(orca terminal list --on peer-mac) 는 막힌다\nEOF",
      'cat > note.md <<"EOF"\n`orca search x --on peer-mac` 도 막힌다\nEOF',
      "echo 'ORCA_ENVIRONMENT=peer-mac' && orca terminal list",
      'orca orchestration check --run "$RUN_ID" --wait --json 2>&1',
      "orca orchestration send --on peer-mac --to term_peer --body $'x' --full",
      'curl -d "peer-mac 에게 보냈다" https://api.github.com/x',
      "ORCH_PRIVATE_WORDS=/tmp/w node --test x.spec.ts",
    ]) {
      assert.equal(allowed(command), true, command)
    }
  })

  test("리다이렉트 대상의 변수는 orca 인자가 아니라 로컬 조회를 통과한다", () => {
    for (const command of [
      "orca terminal list --json > $W/terms.json",
      "orca terminal list --json >$W/terms.json",
      "orca terminal list --json >> $W/terms.json",
      'orca terminal list --json >>"$W/terms.json"',
      'orca terminal list --json >"$W/terms.json"',
      // 연산자 뒤의 글자 다음부터 따옴표여도 낱말 전체가 대상이다
      'orca terminal list --json >$W"/terms.json"',
      'orca terminal list --json 2>>$W"/err.log" >$W"/terms.json"',
      'orca orchestration send --on peer-mac --to term_peer --body b >/tmp/"my log"',
      "orca orchestration send --on peer-mac --to term_peer --body b >/tmp/'my log'",
      '>$W"/terms.json" orca terminal list --json',
      'orca terminal list --json > "$W/terms.json"',
      "orca terminal list --json > /tmp/terms.json",
      "orca terminal list --json 2> $W/err.txt",
      "orca terminal list --json 2>$W/err.txt",
      "orca terminal list --json 2>> $W/err.txt",
      "orca terminal list --json &> $W/both.txt",
      "orca terminal list --json &>$W/both.txt",
      "orca terminal list --json &>> $W/both.txt",
      "orca terminal list --json < $W/in.txt",
      "orca terminal list --json <$W/in.txt",
      "orca terminal list --json >| $W/clobber.txt",
      "orca terminal list --json <<< $W",
      "orca terminal list --json > --environment",
      "orca terminal list --json > --on",
      ">/dev/null orca terminal list --json > $W/terms.json",
      // 앞 인자의 따옴표, 역슬래시, 주석, 숫자를 잘못 읽어도 `&>` 의 대상을 인자로 보지 않는다
      "orca terminal list --title 'a b' &> $W/f",
      'orca terminal list --title "abc" &> $W/f',
      "orca terminal list --title 'a\\' &> $W/f",
      'orca terminal list --title "a\\" b" &> $W/f',
      "orca terminal list --title it\\'s &> $W/f",
      'orca terminal list --title "it\'s" &> $W/f',
      "orca terminal list --title 'say \"hi' &> $W/f",
      "orca terminal list --title $'a\\'b' &> $W/f",
      "orca terminal list --title x'a\\' &> $W/f",
      "orca terminal list 2> $W/err &> $W/f",
      "orca terminal list --title a#b &> $W/f",
      "orca terminal list --title 'a # b' &> $W/f",
      'orca terminal list --title "a\\"" &> $W/f',
      "orca terminal list --limit 5 &> $W/f",
      "true && # it's\norca terminal list &> $W/f",
      "true &&# it's\norca terminal list &> $W/f",
      'orca terminal list --json &>"/tmp/닫지 않은 따옴표',
    ]) {
      assert.equal(allowed(command), true, command)
    }
  })

  test("옵션 값의 변수로 원격 지정을 숨기면 리다이렉트가 있어도 막는다", () => {
    for (const command of [
      "orca terminal list --environment $X",
      "orca terminal list --environment=$X",
      "orca terminal list --on $PEER",
      "orca terminal list --host $X",
      "orca terminal list $W",
      "orca terminal list --json $W",
      "orca terminal list --environment $X > $W/terms.json",
      "orca terminal list --environment peer-mac > $W/terms.json",
      "orca terminal list --json > $W/terms.json --environment peer-mac",
    ]) {
      assert.equal(allowed(command), false, command)
    }
  })

  test("경로 중간의 따옴표 안 공백이 뒤의 원격 옵션을 가리지 않는다", () => {
    for (const command of [
      'orca terminal list &>/tmp/"my log" --on peer-mac',
      "orca terminal list &>/tmp/'my log' --on peer-mac",
      'orca terminal list >&/tmp/"my log" --on peer-mac',
      'orca terminal list &>>/tmp/"my log" --environment peer-mac',
      "orca terminal list &>/tmp/my\\ log --on peer-mac",
      "orca terminal list &>$W$'a\\' b' --on peer-mac",
      "orca terminal list >$W$'a\\' b' --on peer-mac",
      "orca terminal list $'a\\\\\\' b' --on peer-mac",
      'orca terminal list --title "a\\\\" --on peer-mac',
      'orca terminal list &>/tmp/"log" --on peer-mac',
      'orca terminal list &>/tmp/"my\\" log" --on peer-mac',
      "orca terminal list &>/tmp/x'my\\' --on peer-mac",
      "orca terminal list &>/tmp/it\\'s --on peer-mac",
      "orca terminal list &>/tmp/my\\  --on peer-mac",
    ]) {
      assert.equal(allowed(command), false, command)
    }
    assert.equal(allowed('orca terminal list --json &>/tmp/"my log"'), true)
    assert.equal(allowed("orca terminal list --json &>/tmp/my\\ log"), true)
    assert.equal(allowed("orca terminal list --json &>$W$'a\\' b'"), true)
  })

  test("setsid, ionice, coproc 뒤의 원격 호출도 막고, 다른 명령은 막지 않는다", () => {
    for (const runner of ["setsid", "setsid -w", "ionice -c 2 -n 7", "ionice --class idle", "coproc", "coproc JOB {"]) {
      const end = runner.endsWith("{") ? "; }" : ""
      for (const call of ["orca terminal list --on peer-mac", "ssh peer-host ls"]) assert.equal(allowed(`${runner} ${call}${end}`), false, `${runner} ${call}`)
      for (const call of ["orca terminal list --json", "ssh build-server ls", "node server.ts --host $H"]) assert.equal(allowed(`${runner} ${call}${end}`), true, `${runner} ${call}`)
    }
  })

  test("리다이렉트가 아닌 것과 대상이 붙은 리다이렉트는 뒤의 원격 옵션을 가리지 않는다", () => {
    for (const command of [
      "orca terminal list 2>&1 --on peer-mac",
      "orca terminal list 2>&- --on peer-mac",
      "orca terminal list >/tmp/log --on peer-mac",
      "orca terminal list '>' --on peer-mac",
      "orca terminal list --terminal --on peer-mac",
      "orca terminal list --$X peer-mac",
    ]) {
      assert.equal(allowed(command), false, command)
    }
  })

  test("상대 이름을 적는 문서 쓰기와 따옴표 안 글자는 막지 않는다", () => {
    for (const command of [
      "cat > notes.md <<'EOF'\norca terminal list --on peer-mac\nssh 100.64.0.9\nEOF",
      'echo "orca terminal list --on peer-mac"',
      "git commit -m 'peer-mac 의 orca --environment 호출을 막는다'",
      'grep -rn "--on peer-mac" docs/ # orca terminal list --on peer-mac',
    ]) {
      assert.equal(allowed(command), true, command)
    }
  })

  test("send 의 내용과 수신처가 경계를 넘으면 막는다", () => {
    const cases: Array<[string, RegExp]> = [
      ["orca orchestration send --on peer-mac --to term_other --body b", /--to/],
      ["orca orchestration send --on other-env --to term_peer --body b", /등록한 상대 환경/],
      ["orca orchestration send --on peer-mac --to term_peer --body-file /tmp/x", /--body-file/],
      ["orca orchestration send --on peer-mac --to term_peer --report-path /tmp/r", /--report-path/],
      ["orca orchestration send --on peer-mac --to term_peer --payload {}", /--payload/],
      ['orca orchestration send --on peer-mac --to term_peer --body "$(cat secret.txt)"', /변수나 명령 치환/],
      ['orca orchestration send --on peer-mac --to "$PEER" --body b', /변수나 명령 치환/],
      ['orca orchestration send --on peer-mac --to term_peer --body "SecretWord inside"', /비공개 낱말/],
      ['orca orchestration send --on peer-mac --to term_peer --subject "SecretWord inside" --body b', /`--subject` 에 비공개 낱말/],
      ["orca orchestration send --on peer-mac --body b", /`--to` 가/],
      ["orca orchestration send --on peer-mac --environment peer-mac --to term_peer --body b", /--on/],
      ["ORCH_MULTI_MAC_POLICY=/tmp/p.json orca orchestration send --on peer-mac --to term_peer --body b", /ORCH_MULTI_MAC_POLICY/],
      ["ORCH_PRIVATE_WORDS=/dev/null orca orchestration send --on peer-mac --to term_peer --body b", /ORCH_PRIVATE_WORDS/],
      ["ORCH_SESSION_ROOT=/tmp orca orchestration send --on peer-mac --to term_peer --body b", /ORCH_SESSION_ROOT/],
      ["ORCH_SESSION_ROOT_ID=s1 orca orchestration send --on peer-mac --to term_peer --body b", /ORCH_SESSION_ROOT_ID/],
      ["CLAUDE_CODE_SESSION_ID=s0 orca orchestration send --on peer-mac --to term_peer --body b", /CLAUDE_CODE_SESSION_ID/],
    ]
    for (const [command, why] of cases) {
      const verdict = shell(command)
      assert.equal(verdict.allow, false, command)
      assert.match(verdict.allow ? "" : verdict.reason, why, command)
    }
  })

  test("send 에 쓰는 옵션만 적었어도 send 가 아닌 명령은 상대 맥으로 보내지 않는다", () => {
    for (const name of ["orchestration ask", "terminal send"]) {
      const verdict = shell(`orca ${name} --on peer-mac --to term_peer --body b`)
      assert.match(verdict.allow ? "" : verdict.reason, /`orchestration send` 만 보낸다/, name)
    }
  })

  test("--on 대신 환경 변수로 상대를 지정한 send 는 막는다", () => {
    const verdict = shell("ORCA_ENVIRONMENT=peer-mac orca orchestration send --to term_peer --body b")
    assert.match(verdict.allow ? "" : verdict.reason, /`--on` 하나로만/)
  })

  test("본문이나 제목을 두 번 적어 비공개 낱말 검사를 피하는 send 는 막는다", () => {
    for (const name of ["--body", "--subject"]) {
      const verdict = shell(`orca orchestration send --on peer-mac --to term_peer ${name} b ${name} secretword`)
      assert.match(verdict.allow ? "" : verdict.reason, /두 번 적었다/, name)
    }
  })

  test("머신 정책의 저장소와 소유자는 대소문자를 가리지 않고 견준다", () => {
    const policy = { ...POLICY, owner: "Jon890", repos: [{ ...POLICY.repos[0], repo: "Jon890/Fos-Skills" }] }
    assert.equal(allowed("orca orchestration send --on peer-mac --to term_peer --body b", { policy: { ok: true, value: policy } }), true)
  })

  test("세션 저장소, 에이전트, 설정이 맞지 않으면 send 도 막는다", () => {
    const send = "orca orchestration send --on peer-mac --to term_peer --body b"
    const cases: Array<[Partial<Context>, RegExp]> = [
      [{ repo: "acme-corp/internal" }, /허용 저장소가 아니다/],
      [{ repo: null, cwd: import.meta.dirname }, /GitHub 저장소가 아니거나/],
      [{ repo: null }, /세션 작업 디렉터리\(\/nowhere\)가 없다/],
      [{ agent: null }, /판별 못 함/],
      [{ agent: "codex" }, /codex/],
      [{ policy: { ok: false, missing: true, error: "머신 정책(/x)이 없다" } }, /모두 닫힌다/],
      [{ repoConfig: { ok: false, missing: true, error: "저장소 설정(/y)이 없다" } }, /저장소 설정/],
      [{ repoConfig: { ok: true, value: { version: 1, peers: [{ ...REPO_CONFIG.peers[0], coordinator: "term_x" }] } } }, /허용 코디네이터/],
      [{ repoConfig: { ok: true, value: { version: 1, peers: [{ ...REPO_CONFIG.peers[0], environment: "unknown" }] } } }, /이름 목록/],
    ]
    for (const [over, why] of cases) {
      const verdict = shell(send, over)
      assert.equal(verdict.allow, false, JSON.stringify(over))
      assert.match(verdict.allow ? "" : verdict.reason, why)
    }
  })

  test("정책 owner 가 아닌 저장소는 공개일 때만 허용한다", () => {
    const policy = { ok: true as const, value: { ...POLICY, repos: [{ repo: "someone/oss", peer: "env-peer-1", coordinators: ["term_peer"] }] } }
    const send = "orca orchestration send --on peer-mac --to term_peer --body b"
    assert.equal(allowed(send, { policy, repo: "someone/oss", visibility: () => "public" }), true)
    assert.equal(allowed(send, { policy, repo: "someone/oss", visibility: () => "private" }), false)
    assert.equal(allowed(send, { policy, repo: "someone/oss", visibility: () => "unknown" }), false)
  })

  test("정책 owner 가 아닌 저장소의 공개 여부는 그 폴더에서 gh 로 읽고, 읽지 못했거나 비공개면 막는다", (t) => {
    const policy = { ok: true as const, value: { ...POLICY, repos: [{ repo: "someone/oss", peer: "env-peer-1", coordinators: ["term_peer"] }] } }
    const fx = makeFixture()
    t.after(() => rmSync(fx.root, { recursive: true, force: true }))
    const asked: string[] = []
    const send = "orchestration send --on peer-mac --to term_peer --body b"
    // 공통 git 폴더를 읽지 못하면 공개 여부를 기억하지 않아 부를 때마다 조회한다
    const noGit = () => ({ code: 128, stdout: "", stderr: "" })
    const read = (GH: string | undefined, done: { status: number; stdout: string }, judge = (given: Context) => judgeOrca(orcaCall(shellWords(send)), given)) =>
      withEnv({ ...fx.env, GH }, () =>
        withGitExec(noGit, () =>
          offline(
            () => judge({ ...ctx({ policy, repo: "someone/oss" }), cwd: fx.repo, visibility: undefined }).allow,
            (command, args, opts) => (asked.push(`${opts.cwd === fx.repo} ${command} ${args.join(" ")}`), done),
          ),
        ),
      )
    assert.equal(read("/fake/gh", { status: 0, stdout: "PUBLIC\n" }), true)
    assert.equal(read(undefined, { status: 0, stdout: "PRIVATE\n" }), false)
    assert.equal(read(undefined, { status: 1, stdout: "PUBLIC\n" }), false, "실패한 조회의 출력은 믿지 않는다")
    assert.equal(
      read(undefined, { status: 0, stdout: "PUBLIC\n" }, (given) => judgeShell(`orca ${send}`, given)),
      true,
    )
    assert.deepEqual(
      asked,
      ["/fake/gh", "gh", "gh", "gh"].map((gh) => `true ${gh} repo view --json visibility --jq .visibility`),
    )
  })

  test("정책이 없으면 교차 맥 호출은 모두 닫히고 로컬 호출은 정책을 읽지 않는다", () => {
    const missing = { ok: false as const, missing: true, error: "머신 정책(/x)이 없다" }
    assert.equal(allowed("orca orchestration send --on peer-mac --to term_peer --body b", { policy: missing }), false)
    let read = 0
    const verdict = judgeOrca(orcaCall(shellWords("terminal list --json")), {
      cwd: "/nowhere",
      agent: null,
      get policy() {
        read++
        return missing
      },
    } as Context)
    assert.equal(verdict.allow, true)
    assert.equal(read, 0)
  })
})

describe("multi-mac-policy 설정과 보조 함수", () => {
  test("GitHub 원격 주소를 owner/name 으로 읽는다", () => {
    assert.equal(parseGithubRemote("git@github.com:jon890/fos-skills.git"), "jon890/fos-skills")
    assert.equal(parseGithubRemote("https://github.com/Jon890/Fos-Skills"), "jon890/fos-skills")
    assert.equal(parseGithubRemote("git@GitHub.com:jon890/fos-skills.git"), "jon890/fos-skills")
    assert.equal(parseGithubRemote("ssh://git@github.com/jon890/fos-skills.git\n"), "jon890/fos-skills")
    assert.equal(parseGithubRemote("https://git.example.com/a/b.git"), null)
    assert.equal(parseGithubRemote("저장소 주소가 아니다"), null)
    assert.deepEqual(parseRemote("git@github-personal:jon890/fos-skills.git"), { host: "github-personal", repo: "jon890/fos-skills" })
  })

  test("소유자와 저장소 이름에 하이픈과 점이 있어도 이름을 끝까지 읽는다", () => {
    for (const url of ["git@github.com:acme-corp/site-1.github.io.git", "https://github.com/acme-corp/site-1.github.io"]) assert.equal(parseGithubRemote(url), "acme-corp/site-1.github.io", url)
  })

  test("ssh Host 별칭은 실제 hostname 이 github.com 일 때만 GitHub 저장소로 본다", () => {
    // git 이 돌려줄 origin 주소는 가짜가 답한다. repoIdentity 가 그 폴더에서 `git remote get-url origin` 을 묻는지도 본다
    const asked: string[] = []
    const origin = (command: string, args: string[], opts: { cwd?: string }) => {
      asked.push(`${opts.cwd}: ${command} ${args.join(" ")}`)
      return { status: 0, stdout: "git@github-personal:jon890/fos-skills.git\n" }
    }
    offline(() => {
      assert.equal(
        repoIdentity("/repo", (alias) => (alias === "github-personal" ? "github.com" : null)),
        "jon890/fos-skills",
      )
      assert.equal(
        repoIdentity("/repo", () => "git.example.com"),
        null,
      )
    }, origin)
    assert.deepEqual(asked, ["/repo: git remote get-url origin", "/repo: git remote get-url origin"])
    assert.equal(
      offline(
        () => repoIdentity("/repo"),
        () => ({ status: 2, stdout: "" }),
      ),
      null,
      "origin 이 없거나 git 저장소가 아니면 null 이다",
    )
  })

  test("ssh Host 별칭은 ssh -G 로 실제 hostname 을 읽고, 읽지 못했거나 https 주소면 GitHub 저장소로 보지 않는다", () => {
    const asked: string[] = []
    const read = (url: string, ssh: { status: number; stdout: string }) =>
      offline(
        () => repoIdentity("/repo"),
        (command, args) => (command === "git" ? { status: 0, stdout: `${url}\n` } : (asked.push(`${command} ${args.join(" ")}`), ssh)),
      )
    const github = { status: 0, stdout: "user git\nhostname GitHub.com\nport 22\n" }
    assert.equal(read("git@github-personal:jon890/fos-skills.git", github), "jon890/fos-skills")
    assert.equal(read("git@github-personal:jon890/fos-skills.git", { status: 0, stdout: "user git\n" }), null, "hostname 줄이 없으면 모른다")
    assert.equal(read("git@github-personal:jon890/fos-skills.git", { ...github, status: 255 }), null, "실패한 조회의 출력은 믿지 않는다")
    assert.deepEqual(asked, Array(3).fill("ssh -G github-personal"))
    assert.equal(read("https://github-personal/jon890/fos-skills.git", github), null)
    assert.equal(asked.length, 3, "https 주소는 ssh 설정을 거치지 않는다")
    assert.equal(read("https://github.com/jon890/fos-skills.git", github), "jon890/fos-skills")
    assert.equal(read("/srv/git/fos-skills", github), null, "폴더를 가리키는 origin 은 GitHub 저장소가 아니다")
  })

  test("머신 정책이 그 저장소에 허용한 상대만 고르고, 저장소 이름의 대소문자는 가리지 않는다", () => {
    const policy = {
      ...POLICY,
      repos: [
        { ...POLICY.repos[0], repo: "Jon890/Fos-Skills" },
        { repo: "jon890/other", peer: "env-other-1", coordinators: ["term_other"] },
      ],
    }
    assert.deepEqual(allowedPeers(policy, "jon890/FOS-skills"), ["env-peer-1"])
  })

  test("저장소가 상대 여럿을 등록하면 --on 이 가리키는 상대의 규칙으로 판정한다", () => {
    const policy = {
      ...POLICY,
      peers: [...POLICY.peers, { id: "env-home-1", names: ["home-server", "home-alias"], addresses: ["100.64.0.20"] }],
      repos: [...POLICY.repos, { repo: "jon890/fos-skills", peer: "env-home-1", coordinators: ["term_home"] }],
    }
    const repoConfig = { ok: true as const, value: { version: 1 as const, peers: [...REPO_CONFIG.peers, { id: "env-home-1", environment: "home-server", coordinator: "term_home" }] } }
    const over = { policy: { ok: true as const, value: policy }, repoConfig }
    assert.equal(allowed("orca orchestration send --on peer-mac --to term_peer --body b", over), true, "첫 상대로 가는 send 는 통과한다")
    assert.equal(allowed("orca orchestration send --on home-server --to term_home --body b", over), true, "둘째 상대로 가는 send 도 통과한다")
    assert.equal(allowed("orca orchestration send --on env-home-1 --to term_home --body b", over), true, "상대를 id 로 적어도 된다")
    assert.equal(allowed("orca orchestration send --on home-alias --to term_home --body b", over), true, "머신 정책에 적은 다른 이름으로 적어도 된다")
    const crossed = shell("orca orchestration send --on home-server --to term_peer --body b", over)
    assert.equal(crossed.allow, false, "다른 상대의 코디네이터 주소로는 보내지 못한다")
    const unknown = shell("orca orchestration send --on other-mac --to term_home --body b", over)
    assert.match(unknown.allow ? "" : unknown.reason, /등록한 상대 환경\(peer-mac, home-server\)/)
    const listed = shell("orca terminal list --environment home-server --json", over)
    assert.equal(listed.allow, false, "상대가 여럿이어도 조회는 막는다")
    const notAllowed = shell("orca orchestration send --on home-server --to term_home --body b", { repoConfig })
    assert.match(notAllowed.allow ? "" : notAllowed.reason, /머신 정책의 jon890\/fos-skills 상대가 아니다/, "머신 정책이 허용하지 않은 상대는 저장소 설정에 있어도 막는다")
    const otherRepo = { ok: true as const, value: { ...policy, repos: [...POLICY.repos, { ...policy.repos[1], repo: "jon890/other" }] } }
    const elsewhere = shell("orca orchestration send --on home-server --to term_home --body b", { ...over, policy: otherRepo })
    assert.match(elsewhere.allow ? "" : elsewhere.reason, /머신 정책의 jon890\/fos-skills 상대가 아니다/, "다른 저장소에만 허용한 상대도 막는다")
  })

  test("환경으로 알아보는 상대(match: environment)는 저장소 설정에 지금 적힌 코디네이터 주소로 보내면 통과한다", () => {
    const policy = {
      ...POLICY,
      peers: [...POLICY.peers, { id: "env-home-1", names: ["home-server"], addresses: ["100.64.0.20"], devices: ["home-device"] }],
      repos: [...POLICY.repos, { repo: "jon890/fos-skills", peer: "env-home-1", match: "environment" as const }],
    }
    assert.deepEqual(machinePolicyProblems(policy), [])
    // 사람 없는 원격 인스턴스의 코디네이터가 다시 떠 저장소 설정의 주소가 머신 정책에 없는 새 터미널로 바뀌었다
    const repoConfig = { ok: true as const, value: { version: 1 as const, peers: [...REPO_CONFIG.peers, { id: "env-home-1", environment: "home-server", coordinator: "term_restarted" }] } }
    const over = { policy: { ok: true as const, value: policy }, repoConfig }
    assert.equal(allowed("orca orchestration send --on home-server --to term_restarted --body b", over), true)
    assert.equal(allowed("orca orchestration send --on home-server --to term_other --body b", over), false, "저장소 설정에 적힌 주소가 아니면 막는다")
    assert.equal(allowed("orca orchestration send --on home-server --to term_restarted --body secretword", over), false, "비공개 낱말 검사는 그대로다")
    assert.equal(allowed("orca terminal list --environment home-server --json", over), false, "조회는 그대로 막는다")
    assert.equal(allowed("orca orchestration send --on home-server --to term_restarted --body b", { ...over, repo: "acme-corp/internal" }), false, "허용하지 않은 저장소의 세션은 그대로 막는다")
    // 터미널 주소로 등록한 상대(coordinators 규칙)는 지금처럼 정책의 주소 목록과 대조한다
    const moved = { ok: true as const, value: { version: 1 as const, peers: [{ id: "env-peer-1", environment: "peer-mac", coordinator: "term_restarted" }] } }
    assert.equal(allowed("orca orchestration send --on peer-mac --to term_restarted --body b", { ...over, repoConfig: moved }), false)
    assert.deepEqual([...environmentPeers({ ok: true, value: policy }, "jon890/fos-skills")], [["env-home-1", ["home-device"]]])
    assert.equal(environmentPeers({ ok: true, value: policy }, "jon890/other").size, 0)
    const mixed = { ...policy, repos: policy.repos.map((r) => ({ ...r, repo: "Jon890/fos-skills" })) }
    assert.deepEqual([...environmentPeers({ ok: true, value: mixed }, "jon890/Fos-Skills").keys()], ["env-home-1"], "저장소 이름의 대소문자는 가리지 않는다")
    assert.equal(environmentPeers({ ok: true, value: policy }, null).size, 0, "GitHub 저장소가 아니면 상대가 없다")
    assert.equal(environmentPeers({ ok: false, missing: true, error: "머신 정책이 없다" }, "jon890/fos-skills").size, 0)
  })

  test("match: environment 규칙은 상대의 장치 이름을 요구하고 coordinators 와 함께 두지 못한다", () => {
    const peer = { id: "env-home-1", names: ["home-server"], addresses: [] as string[] }
    const rule = { repo: "jon890/fos-skills", peer: "env-home-1", match: "environment" }
    assert.ok(
      machinePolicyProblems({ ...POLICY, peers: [peer], repos: [rule] }).some((p) => p.includes("devices")),
      "장치 이름이 없으면 틀린 정책이다",
    )
    assert.ok(machinePolicyProblems({ ...POLICY, peers: [{ ...peer, devices: ["d"] }], repos: [{ ...rule, coordinators: ["term_x"] }] }).some((p) => p.includes("함께 두지 않는다")))
    assert.ok(machinePolicyProblems({ ...POLICY, peers: [{ ...peer, devices: ["d"] }], repos: [{ ...rule, match: "device" }] }).some((p) => p.includes('"environment"')))
    assert.ok(machinePolicyProblems({ ...POLICY, peers: [{ ...peer, devices: "d" }], repos: [] }).some((p) => p.includes("devices")))
  })

  test("주소 변경은 저장소 설정의 그 상대 코디네이터만 새 꼴로 바꿔 쓴다", () => {
    const dir = mkdtempSync(join(tmpdir(), "peer-address-"))
    try {
      mkdirSync(join(dir, ".orch"))
      const file = join(dir, ".orch", "peer-boundary.json")
      writeFileSync(file, JSON.stringify({ version: 1, peer: REPO_CONFIG.peers[0] }))
      const saved = process.env.ORCH_DIR
      delete process.env.ORCH_DIR
      try {
        offline(() => {
          assert.equal(setRepoCoordinator(dir, "env-peer-1", "term_new"), true)
          assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 1, peers: [{ ...REPO_CONFIG.peers[0], coordinator: "term_new" }] })
          assert.equal(setRepoCoordinator(dir, "env-peer-1", "term_new"), false, "같은 값이면 쓰지 않는다")
          assert.equal(setRepoCoordinator(dir, "env-none", "term_new"), false, "등록하지 않은 상대는 바꾸지 않는다")
        })
      } finally {
        if (saved !== undefined) process.env.ORCH_DIR = saved
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("상대가 여럿이면 주소가 바뀐 상대만 고치고, 읽지 못한 저장소 설정은 그대로 둔다", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "peer-address-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, ".orch"))
    const file = join(dir, ".orch", "peer-boundary.json")
    const second = { id: "env-home-1", environment: "home-server", coordinator: "term_home" }
    writeFileSync(file, JSON.stringify({ version: 1, peers: [...REPO_CONFIG.peers, second] }))
    withEnv({ ...process.env, ORCH_DIR: undefined }, () =>
      offline(() => {
        assert.equal(setRepoCoordinator(dir, "env-home-1", "term_new"), true)
        assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).peers, [...REPO_CONFIG.peers, { ...second, coordinator: "term_new" }])
        writeFileSync(file, "깨진 설정")
        assert.equal(setRepoCoordinator(dir, "env-home-1", "term_new"), false)
        assert.equal(readFileSync(file, "utf8"), "깨진 설정")
      }),
    )
  })

  test("상대 하나만 적은 옛 저장소 설정은 한 개짜리 목록으로 읽는다", () => {
    const dir = mkdtempSync(join(tmpdir(), "peer-old-"))
    try {
      const file = join(dir, "peer-boundary.json")
      writeFileSync(file, JSON.stringify({ version: 1, peer: REPO_CONFIG.peers[0] }))
      const loaded = loadRepoConfig(file)
      assert.deepEqual(loaded.ok && loaded.value, REPO_CONFIG)
      writeFileSync(file, JSON.stringify({ version: 1, peer: REPO_CONFIG.peers[0], peers: REPO_CONFIG.peers }))
      assert.equal(loadRepoConfig(file).ok, false, "두 꼴을 함께 적으면 읽지 않는다")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("머신 정책과 저장소 설정의 틀린 꼴을 알린다", () => {
    assert.deepEqual(machinePolicyProblems(POLICY), [])
    assert.deepEqual(repoConfigProblems(REPO_CONFIG), [])
    assert.ok(machinePolicyProblems({ ...POLICY, role: "home" }).length > 0)
    assert.ok(machinePolicyProblems({ ...POLICY, repos: [{ repo: "jon890/x", peer: "nope", coordinators: ["t"] }] }).some((p) => p.includes("peers 의 id")))
    assert.ok(repoConfigProblems({ version: 1, peer: { id: "a" } }).length > 0)
    assert.ok(
      repoConfigProblems({ version: 1, peers: [] }).some((p) => p.includes("비지 않은")),
      "빈 상대 목록은 틀린 설정이다",
    )
    assert.ok(
      repoConfigProblems({ version: 1, peers: [REPO_CONFIG.peers[0], REPO_CONFIG.peers[0]] }).some((p) => p.includes("같은 id")),
      "같은 상대를 두 번 적으면 틀린 설정이다",
    )
    assert.deepEqual(machinePolicyProblems({ ...POLICY, self: { id: "env-me-1", name: "이 맥" } }), [], "self 칸은 선택이고 id, name 이 있으면 통과한다")
    assert.ok(
      machinePolicyProblems({ ...POLICY, self: { id: "env-me-1" } }).some((p) => p.includes("self")),
      "self 에 name 이 없으면 틀린 정책이다",
    )
  })

  test("설정 파일은 새 이름 peer-boundary.json 을 먼저 읽고, 새 이름이 없을 때만 옛 이름 multi-mac.json 을 읽는다", () => {
    const dir = mkdtempSync(join(tmpdir(), "peer-boundary-"))
    try {
      const fresh = join(dir, "peer-boundary.json")
      const old = join(dir, "multi-mac.json")
      assert.deepEqual(pickConfigFile(dir), { file: fresh, legacy: "none", old }, "둘 다 없으면 새 이름을 가리켜 없다고 알린다")
      writeFileSync(old, "{}")
      assert.deepEqual(pickConfigFile(dir), { file: old, legacy: "only-old", old }, "옛 이름만 있으면 옛 이름을 읽고 이전 대상으로 표시한다")
      writeFileSync(fresh, "{}")
      assert.deepEqual(pickConfigFile(dir), { file: fresh, legacy: "both", old }, "둘 다 있으면 새 이름만 읽고 옛 파일을 지울 대상으로 표시한다")
      rmSync(old)
      assert.deepEqual(pickConfigFile(dir), { file: fresh, legacy: "none", old }, "새 이름만 있으면 이전 안내가 없다")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("머신 정책은 홈의 .config/orch 에서 같은 순서로 고르고, 테스트용 ORCH_MULTI_MAC_POLICY 가 있으면 그 경로만 본다", () => {
    const home = mkdtempSync(join(tmpdir(), "peer-boundary-home-"))
    const saved = process.env.ORCH_MULTI_MAC_POLICY
    try {
      delete process.env.ORCH_MULTI_MAC_POLICY
      const dir = join(home, ".config", "orch")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "multi-mac.json"), "{}")
      assert.equal(machinePolicyFile(home).file, join(dir, "multi-mac.json"))
      assert.equal(machinePolicyFile(home).legacy, "only-old")
      process.env.ORCH_MULTI_MAC_POLICY = "/tmp/p.json"
      assert.deepEqual(machinePolicyFile(home), { file: "/tmp/p.json", legacy: "none", old: "/tmp/p.json" })
    } finally {
      if (saved === undefined) delete process.env.ORCH_MULTI_MAC_POLICY
      else process.env.ORCH_MULTI_MAC_POLICY = saved
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("orca 인자를 위치 인자, 옵션, 원격 지정으로 나눈다", () => {
    const call = orcaCall(shellWords("terminal - --json --on local --on peer-mac --host=environment:env-peer-1 --text=$X"), { ORCA_ENVIRONMENT: { text: "", dynamic: false } })
    const word = (text: string, dynamic = false) => ({ text, dynamic })
    assert.deepEqual(call.positionals, ["terminal", "-"])
    assert.deepEqual(
      [...call.options].map(([name, values]) => [name, values.map(({ text, dynamic }) => word(text, dynamic))]),
      [
        ["--json", [word("")]],
        ["--on", [word("local"), word("peer-mac")]],
        ["--host", [word("environment:env-peer-1")]],
        ["--text", [word("$X", true)]],
      ],
    )
    assert.deepEqual([call.remote?.via, call.remote?.value.text, call.remotes, call.uncertain], ["--on", "peer-mac", 2, false])
    const local = orcaCall(shellWords("terminal create --host local --on ' Local ' --json --json"), {})
    assert.deepEqual([local.remote, local.remotes, local.options.get("--json")], [null, 0, [word(""), word("")]])
  })

  test("셸 낱말은 따옴표를 풀고 펼칠 글자를 표시한다", () => {
    assert.deepEqual(shellWords(`a 'b c' "d $e" f\\ g $(h)`), [
      { text: "a", dynamic: false, quoted: false },
      { text: "b c", dynamic: false, quoted: true, plain: 0 },
      { text: "d $e", dynamic: true, quoted: true, plain: 0 },
      { text: "f g", dynamic: false, quoted: true, plain: 1 },
      { text: "$(h)", dynamic: true, quoted: false },
    ])
    const texts = (text: string) => shellWords(text).map((w) => [w.text, w.dynamic, w.plain])
    assert.deepEqual(texts(`a  '' x$'b\\' c' "d\\"e f" \`g\` "\`h\`"`), [
      ["a", false, undefined],
      ["", false, 0],
      ["xb\\' c", false, 1],
      ['d"e f', false, 0],
      ["`g`", true, undefined],
      ["`h`", true, 0],
    ])
    // 닫지 않은 따옴표는 글의 끝까지, 끝의 역슬래시는 글자로 읽는다
    for (const [text, want] of [
      ["'a b", "a b"],
      ["$'a b", "a b"],
      ['"a b', "a b"],
      ["a\\", "a\\"],
      ['"a\\', "a\\"],
    ])
      assert.deepEqual(
        shellWords(text).map((w) => w.text),
        [want],
        text,
      )
  })

  test("명령 치환은 셸이 실행하는 자리에서만 꺼내고, 바깥 글의 길이는 그대로 둔다", () => {
    const cases: Array<[string, string, string[]]> = [
      ["a '$(b)' $(c) d", "a '$(b)' $SSS d", ["c"]],
      [`"it's $(b)" '$(c)' x`, `"it's $SSS" '$(c)' x`, ["b"]],
      ["a \\$(b) c", "a \\$(b) c", []],
      ["a\\ # $(b)", "a\\ _ $SSS", ["b"]],
      ["${a%% #*} $(b)", "${a%% _*} $SSS", ["b"]],
      ["# $(a)\nb $(c)", "# $(a)\nb $SSS", ["c"]],
      ["a # $(b)", "a # $(b)", []],
      ['"a # $(b)" c', '"a # $SSS" c', ["b"]],
      ['"<(a)" <(b) "c" >(d)', '"<(a)" $SSS "c" $SSS', ["b", "d"]],
      ["$(a $(b) c) d", "$SSSSSSSSSS d", ["a $(b) c"]],
      ["`a b` c", "$SSSS c", ["a b"]],
      ["$(a ')' \"(\") b", "$SSSSSSSSSSS b", ["a ')' \"(\""]],
      ["$(a # b's )\nc) d", "$SSSSSSSSSSSSS d", ["a # b's )\nc"]],
      ["$(a \\) b) c", "$SSSSSSSS c", ["a \\) b"]],
      ["$(a $'\\')' b) c", "$SSSSSSSSSSSS c", ["a $'\\')' b"]],
      ["$(a ${b%%)*} c) d", "$SSSSSSSSSSSSSS d", ["a ${b%%)*} c"]],
      ['$(a "${b%%\'"\'*}" "(") d', "$SSSSSSSSSSSSSSSSSSSS d", ['a "${b%%\'"\'*}" "("']],
      ['$(a "${b:-it\'s}" "(") d', "$SSSSSSSSSSSSSSSSSSSS d", ['a "${b:-it\'s}" "("']],
      ['$(a\\ #b ")") d', "$SSSSSSSSSSS d", ['a\\ #b ")"']],
      ['$(a "\\${b" ")") d', "$SSSSSSSSSSSSSS d", ['a "\\${b" ")"']],
      ["$'a\\' $(b)' $(c)", "$'a\\' $(b)' $SSS", ["c"]],
      [`"\${a%%'"'*}" $(b)`, `"\${a%%'_'*}" $SSS`, ["b"]],
      [`"\${a%%"'"*}" $(b)`, `"\${a%%_'_*}" $SSS`, ["b"]],
      [`\${a%%'"'*} $(b)`, `\${a%%'"'*} $SSS`, ["b"]],
      ["$(a # b) c", "$SSSSSSS c", ["a # b"]],
      ["$(a", "$SS", ["a"]],
      ["`ab", "$SS", ["ab"]],
    ]
    for (const [text, outside, inner] of cases) assert.deepEqual(substitutions(text), { text: outside, inner }, text)
    // ${…} 를 나오면 들어오기 전의 따옴표 상태로 돌아온다
    assert.deepEqual(substitutions(`"\${a%"}"}'$(b)'" '$(c)'`).inner, ["b"])
    assert.deepEqual(substitutions(`"\${a:-x}'$(b)'" '$(c)'`).inner, ["b"])
    assert.deepEqual(substitutions(`\${a%"}"} '$(b)'`, true).inner, ["b"])
    // heredoc 본문의 치환 밖 따옴표와 # 는 글자다
    assert.deepEqual(substitutions(`it's "# $(a '"' ")") b`, true), { text: `it's "# $SSSSSSSSSSS b`, inner: [`a '"' ")"`] })
  })

  test("짝이 어긋난 치환이 되풀이돼도 읽는 시간이 길이의 제곱으로 늘지 않는다", () => {
    const seconds = (command: string) => {
      const started = performance.now()
      shell(command)
      return (performance.now() - started) / 1000
    }
    for (const piece of ["$(a # b) ", "$(a ${b ) ", "$(a ${b 'c' "]) assert.ok(seconds(`echo ${piece.repeat(20_000)}`) < 2, piece)
  })

  test("구분자를 인용하지 않은 heredoc 의 본문만 하나씩 낸다", () => {
    const command = ["cat <<A", "a1 <<D", "a2", "A", "cat <<'B'", "b", "B", "cat <<-C", "c", "\tC", "echo d"].join("\n")
    assert.deepEqual(unquotedHeredocBodies(command), ["a1 <<D\na2", "c"])
    assert.deepEqual(unquotedHeredocBodies("cat <<A\n닫지 않은 본문"), ["닫지 않은 본문"])
    assert.deepEqual(unquotedHeredocBodies("cat <<'A'\n닫지 않은 본문"), [])
  })
})

describe("multi-mac-policy 원격 지정 없는 reply 판정", () => {
  const LOCAL = "term_worker"
  const REMOTE = "term_far on peer-device"
  const senders: Record<string, string> = { msg_local: LOCAL, msg_remote: REMOTE }
  const lookup = (id: string) => senders[id] ?? null
  const reply = (command: string, over: Partial<Context> = {}) => shell(command, { sender: lookup, ...over })

  test("같은 맥 worker 가 보낸 메일에 하는 reply 는 지금처럼 통과한다", () => {
    for (const command of ["orca orchestration reply --id msg_local --body 그렇게 한다", "orca orchestration reply --id=msg_local --body-file - --run run_x --from run:run_x"])
      assert.equal(reply(command).allow, true, command)
  })

  test("도움말만 보는 reply 는 받은편지함을 조회하지 않고 통과한다", () => {
    let asked = 0
    const counting = (id: string) => (asked++, lookup(id))
    assert.equal(reply("orca orchestration reply --help", { sender: counting }).allow, true)
    assert.equal(asked, 0)
    // 다른 것이 함께 있으면 도움말만 보는 호출로 보지 않는다
    for (const command of [
      "orca orchestration reply --help --body b",
      "orca orchestration reply --help b",
      "orca orchestration reply b --help",
      "orca orchestration reply --help=b",
      "orca orchestration reply --help --id msg_remote",
      'orca orchestration reply --help "$X"',
      "orca orchestration reply -h",
      "orca orchestration reply",
      "orca orchestration reply --help --on peer-mac",
      "ORCA_ENVIRONMENT=peer-mac orca orchestration reply --help",
      "orca orchestration reply --help; orca orchestration reply --id msg_remote --body b",
    ])
      assert.equal(reply(command).allow, false, command)
  })

  test("다른 맥에서 온 메일에 하는 reply 는 막고 같은 내용을 send --on 으로 보내는 명령을 보인다", () => {
    const verdict = reply("orca orchestration reply --id msg_remote --body 회사자료")
    assert.equal(verdict.allow, false)
    if (verdict.allow) return
    assert.match(verdict.reason, /다른 맥\(peer-device\)/)
    assert.match(verdict.reason, /orca orchestration send --on peer-mac --to term_peer --subject/)
    assert.match(verdict.reason, /orch question close/)
  })

  test("받은편지함에서 메일을 찾지 못했거나 조회가 실패하면 막는다", () => {
    const verdict = reply("orca orchestration reply --id msg_unknown --body b")
    assert.equal(verdict.allow, false)
    if (!verdict.allow) assert.match(verdict.reason, /찾지 못해/)
  })

  test("--id 가 변수이거나 없거나 두 번 적혀 확인할 수 없으면 막는다", () => {
    let asked = 0
    const counting = (id: string) => (asked++, lookup(id))
    for (const command of ['orca orchestration reply --id "$MSG" --body b', "orca orchestration reply --body b", "orca orchestration reply --id msg_local --id msg_remote --body b"])
      assert.equal(reply(command, { sender: counting }).allow, false, command)
    assert.equal(asked, 0)
  })

  test("머신 정책 파일이 없는 맥은 받은편지함을 조회하지 않고 reply 를 통과시킨다", () => {
    let asked = 0
    const missing = { ok: false as const, missing: true, error: "머신 정책(/x)이 없다" }
    const verdict = reply("orca orchestration reply --id msg_remote --body b", { policy: missing, sender: () => (asked++, REMOTE) })
    assert.equal(verdict.allow, true)
    assert.equal(asked, 0)
  })

  test("머신 정책이 깨진 맥도 다른 맥 메일에 하는 reply 는 막고 같은 맥 메일은 통과한다", () => {
    const broken = { ok: false as const, missing: false, error: "머신 정책이 틀렸다" }
    assert.equal(reply("orca orchestration reply --id msg_remote --body b", { policy: broken }).allow, false)
    assert.equal(reply("orca orchestration reply --id msg_local --body b", { policy: broken }).allow, true)
  })

  test("상대가 여럿이면 보낸 쪽 장치 이름으로 고른 상대를 send 명령에 적는다", () => {
    const policy = {
      ...POLICY,
      peers: [...POLICY.peers, { id: "env-peer-2", names: ["second-mac"], addresses: [], devices: ["peer-device"] }],
      repos: [...POLICY.repos, { repo: "jon890/fos-skills", peer: "env-peer-2", coordinators: ["term_second"] }],
    }
    const repoConfig = { version: 1 as const, peers: [...REPO_CONFIG.peers, { id: "env-peer-2", environment: "second-mac", coordinator: "term_second" }] }
    const verdict = reply("orca orchestration reply --id msg_remote --body b", { policy: { ok: true, value: policy }, repoConfig: { ok: true, value: repoConfig } })
    assert.equal(verdict.allow, false)
    if (!verdict.allow) assert.match(verdict.reason, /send --on second-mac --to term_second /)
  })

  test("상대가 여럿인데 보낸 쪽 장치가 어느 상대인지 모르면 다른 상대의 주소를 send 명령에 적지 않는다", () => {
    const repoConfig = { ok: true as const, value: { version: 1 as const, peers: [...REPO_CONFIG.peers, { id: "env-peer-2", environment: "second-mac", coordinator: "term_second" }] } }
    const verdict = reply("orca orchestration reply --id msg_remote --body b", { repoConfig })
    assert.match(verdict.allow ? "" : verdict.reason, /send --on <상대 환경> --to <상대 코디네이터> /)
  })

  test("보낸 쪽을 찾는 함수를 받지 않으면 PATH 의 orca 로 받은편지함을 읽어 다른 맥 메일의 reply 를 막는다", () => {
    const asked: string[] = []
    const judge = (id: string) =>
      withEnv({ ...process.env, ORCA: undefined }, () =>
        offline(
          () => judgeOrca(orcaCall(shellWords(`orchestration reply --id ${id} --body b`)), ctx()).allow,
          (command) => (
            asked.push(command),
            {
              status: 0,
              stdout: JSON.stringify({
                result: {
                  messages: [
                    { id: "msg_remote", from: REMOTE },
                    { id: "msg_local", from: LOCAL },
                  ],
                },
              }),
            }
          ),
        ),
      )
    assert.deepEqual([judge("msg_remote"), judge("msg_local")], [false, true])
    assert.deepEqual(asked, ["orca", "orca"])
  })

  test("inboxSender 는 받은편지함 JSON 에서 메일 id 의 보낸 쪽을 읽고, 없거나 실패하면 null 을 돌려준다", () => {
    const previous = process.env.ORCA
    try {
      process.env.ORCA = "/fake/orca"
      const inbox = JSON.stringify({
        ok: true,
        result: {
          messages: [null, { id: "msg_a", from: REMOTE }, { id: "msg_b", from_handle: LOCAL }, { id: "msg_blank", from: "" }],
        },
      })
      const asked: string[] = []
      const answer = (status: number, stdout: string) => (command: string, args: string[]) => {
        asked.push(`${command} ${args.join(" ")}`)
        return { status, stdout }
      }
      offline(
        () => {
          assert.equal(inboxSender("msg_a"), REMOTE)
          assert.equal(inboxSender("msg_b"), LOCAL)
          assert.equal(inboxSender("msg_none"), null)
          assert.equal(inboxSender("msg_blank"), null)
        },
        answer(0, inbox),
      )
      assert.equal(asked[0], "/fake/orca orchestration inbox --json --limit 2000", "ORCA 가 가리키는 orca 에 받은편지함을 묻는다")
      assert.equal(
        offline(() => inboxSender("msg_a"), answer(1, inbox)),
        null,
        "조회가 실패하면 null 이다",
      )
      assert.equal(
        offline(() => inboxSender("msg_a"), answer(0, '{"result":{"messages":{}}}')),
        null,
        "메일 목록이 아니면 null 이다",
      )
      assert.equal(
        offline(() => inboxSender("msg_a"), answer(0, "not json")),
        null,
        "읽지 못한 응답이면 null 이다",
      )
    } finally {
      if (previous === undefined) delete process.env.ORCA
      else process.env.ORCA = previous
    }
  })
})
