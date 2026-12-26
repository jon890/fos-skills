// 원격 셸의 명령 구성과 전송 목록을 함수로 확인한다. 원격 실행 결과와 로컬 전환은 remote-run-flow.spec.ts 가 확인한다.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import {
  GRADLE_STALE_DAYS,
  SETUP_FAILED,
  depsFailure,
  depsPlan,
  gradleHash,
  gradleSweepLine,
  heldOutput,
  judge,
  loadRemote,
  lockHash,
  markerReader,
  packList,
  record,
  recordBase,
  remoteArgv,
  remoteScript,
  shortCommand,
  sshArgv,
} from "./remote-run.ts"
import type { Deps } from "./remote-run.ts"
import { exitCode, remoteLog, wrappedArgs } from "../../../../scripts/run-tests.ts"
import { withRun } from "../lib/proc.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"

test("전송 목록은 추적 파일과 무시 대상이 아닌 새 파일을 담고 삭제된 파일을 뺀다", (t) => {
  const repo = tempDir("remote-file-list-", t)
  const git = new MemoryGit()
  assert.equal(git.run(["init", "-q"], { cwd: repo }).code, 0)
  for (const [name, body] of [
    [".gitignore", "ignored.txt\n"],
    ["check.sh", "exit 0"],
    ["gone.txt", "x"],
  ]) {
    writeFileSync(join(repo, name), body)
  }
  assert.equal(git.run(["-C", repo, "add", "-A"]).code, 0)
  unlinkSync(join(repo, "gone.txt"))
  writeFileSync(join(repo, "extra.txt"), "uncommitted-file\n")
  writeFileSync(join(repo, "ignored.txt"), "x")
  const files = packList(repo, (exe, args) => {
    assert.equal(exe, "git")
    assert.deepEqual(args, ["-C", repo, "ls-files", "-co", "--exclude-standard", "-z"])
    const got = git.run(args)
    return { ...got, status: got.code }
  })
  assert.deepEqual(files.sort(), [".gitignore", "check.sh", "extra.txt"])
})

test("전송 목록은 하위 모듈과 중첩 저장소를 폴더째 담지 않고, 그 저장소가 무시하지 않는 파일만 담는다", (t) => {
  // git 은 하위 모듈을 `sub`, 추적하지 않는 중첩 저장소를 `nested/` 한 줄로 낸다. 그대로 묶으면 tar 가 .env 와 .git 까지 넣는다
  const repo = tempDir("remote-nested-", t)
  for (const dir of ["sub/.git", "sub/deep/.git", "nested/.git", "empty"]) mkdirSync(join(repo, dir), { recursive: true })
  for (const name of ["a.txt", "sub/u.txt", "sub/.env", "sub/deep/d.txt", "nested/b.txt", "nested/.env"]) writeFileSync(join(repo, name), "x")
  const answers: Record<string, string[]> = {
    [repo]: ["a.txt", "sub", "empty", "nested/"],
    [join(repo, "sub")]: ["u.txt", "gone.txt", "deep"],
    [join(repo, "sub/deep")]: ["d.txt"],
    [join(repo, "nested")]: ["b.txt"],
  }
  const listed = (dir: string) => ({ status: 0, stdout: (answers[dir] ?? []).map((name) => `${name}\0`).join(""), stderr: "" })
  assert.deepEqual(packList(repo, (_exe, args) => listed(args[1])).sort(), ["a.txt", "nested/b.txt", "sub/deep/d.txt", "sub/u.txt"])
  // 중첩 저장소를 읽지 못하면 그 파일을 뺀 채 보내지 않는다
  assert.throws(() => packList(repo, (_exe, args) => (args[1] === repo ? listed(repo) : { status: 128, stdout: "", stderr: "broken" })), /보낼 파일을 읽지 못했다: broken/)
})

test(".git 이 없는 하위 모듈 폴더에 파일이 있으면 말없이 빼지 않고 오류를 낸다", (t) => {
  const repo = tempDir("remote-bare-", t)
  for (const dir of ["sub", "empty", "was-file"]) mkdirSync(join(repo, dir))
  for (const name of ["sub/u.txt", "was-file/in.txt"]) writeFileSync(join(repo, name), "x")
  const listed = (...names: string[]) => packList(repo, () => ({ status: 0, stdout: names.map((name) => `${name}\0`).join(""), stderr: "" }))
  assert.throws(() => listed("empty", "sub"), /sub 폴더에 파일이 있지만 \.git 이 없어/)
  assert.throws(() => listed("was-file/in.txt", "sub"), /sub 폴더에 파일이 있지만/, "다른 폴더의 파일을 보내도 이 폴더가 빠진 것은 그대로다")
  // 추적하던 파일이 폴더로 바뀌면 git 은 옛 이름과 폴더 안의 파일을 함께 낸다
  assert.deepEqual(listed("empty", "was-file/in.txt", "was-file"), ["was-file/in.txt"])
})

test("원격 셸은 전송 파일을 git 색인에 올리고 검사 임시 폴더를 따로 두며 두 폴더를 정리한다", () => {
  const script = remoteScript(["node", "scripts/run-tests.ts", "--changed"], "nonce", { lockHash: null, dir: "nested folder" })
  assert.match(script, /d=\$\(mktemp -d "\$base\/orch-remote-XXXXXX"\)/)
  assert.match(script, /rt=\$\(mktemp -d "\$base\/orch-remote-XXXXXX"\)/)
  assert.match(script, /trap 'rm -rf "\$d" \$\{rt:\+"\$rt"\}' EXIT/)
  assert.match(script, /tar -xf - -C "\$d"[\s\S]+cd "\$d"[\s\S]+unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX/)
  assert.match(script, /git -c init.defaultBranch=main init -q && git -c core.excludesFile=\/dev\/null add -A/)
  assert.match(script, /cd 'nested folder'[\s\S]+TMPDIR=\$rt\nexport TMPDIR[\s\S]+'node' 'scripts\/run-tests.ts' '--changed'/)
})

test("처음 쓰는 의존성은 잠금 파일 해시 아래에 설치하고 검사를 시작하기 전에 링크한다", (t) => {
  const repo = tempDir("remote-deps-", t)
  const sent = () => true
  assert.equal(lockHash(repo, sent), null)
  writeFileSync(join(repo, "package.json"), "{}\n")
  writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n')
  const hash = lockHash(repo, sent)
  assert.match(hash ?? "", /^[0-9a-f]{64}$/)
  const script = remoteScript(["./check.sh"], "nonce", { lockHash: hash })
  assert.ok(script.includes(`c="$HOME/.cache/orch-remote/deps/${hash}"`))
  assert.match(script, /if \[ ! -d "\$c\/node_modules" \]; then[\s\S]+cp package.json package-lock.json[\s\S]+npm ci --ignore-scripts --no-audit --no-fund/)
  assert.match(
    script,
    /mkdir -p "\$c" && node -e "fs\.renameSync\(process\.argv\[1\], process\.argv\[2\]\)" "\$t\/node_modules" "\$c\/node_modules"[\s\S]+ln -s "\$c\/node_modules" node_modules[\s\S]+'\.\/check.sh'/,
  )
})

test("git 이 무시해 보내지 않는 package-lock.json 은 없는 것으로 보고 원격에서 설치하지 않는다", (t) => {
  const repo = tempDir("remote-ignored-lock-", t)
  const git = new MemoryGit()
  assert.equal(git.run(["init", "-q"], { cwd: repo }).code, 0)
  for (const [name, body] of [
    [".gitignore", "package-lock.json\n"],
    ["package.json", "{}\n"],
    ["package-lock.json", '{"lockfileVersion":3}\n'],
  ])
    writeFileSync(join(repo, name), body)
  const hashOf = () => {
    const files = packList(repo, (_exe, args) => {
      const got = git.run(args)
      return { ...got, status: got.code }
    })
    return lockHash(repo, (path) => files.includes(path))
  }
  assert.equal(hashOf(), null)
  // 원격 셸이 보내지 않은 파일을 복사하다 70 으로 끝나지 않는다
  assert.doesNotMatch(remoteScript(["./check.sh"], "nonce", { lockHash: hashOf() }), /package-lock\.json/)
  writeFileSync(join(repo, ".gitignore"), "")
  assert.match(hashOf() ?? "", /^[0-9a-f]{64}$/)
})

test("원격 node 와 JDK 버전이 다르거나 없으면 검사 시작 전에 준비 실패로 끝낸다", () => {
  for (const jdk of ["8", "21"]) {
    const script = remoteScript(["./check.sh"], "nonce", { node: "24", jdk, lockHash: null })
    assert.match(script, /node --version[\s\S]+v'24'\|v'24'\.\*/)
    assert.ok(script.includes('jv=$("${JAVA_HOME:+$JAVA_HOME/bin/}java" -version 2>&1)'))
    assert.ok(script.includes('case "$jv" in 1.*) jm=${jv#1.}; jm=${jm%%[!0-9]*};; *) jm=${jv%%[!0-9]*};; esac'))
    assert.ok(script.includes(`[ "$jm" = '${jdk}' ]`))
    assert.match(script, new RegExp(`원격에 java 가 없다[^\\n]+exit ${SETUP_FAILED}`))
    assert.ok(script.indexOf("원격 JDK") < script.indexOf("start\\n"))
  }
})

test("브라우저 준비는 기본 및 플랫폼별 리비전을 찾고 캐시 경로와 준비 실패를 구분한다", () => {
  const script = remoteScript(["./check.sh"], "nonce", { browsers: ["chromium", "webkit"], lockHash: null })
  for (const part of [
    "node_modules/playwright-core/browsers.json",
    "node_modules/playwright-core/.local-browsers",
    "$HOME/Library/Caches/ms-playwright",
    "${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright",
    "pb=$PLAYWRIGHT_BROWSERS_PATH",
    "for b in 'chromium' 'webkit'",
    "found.revision, ...Object.values(found.revisionOverrides || {})",
    '[ -d "$pb/$x" ] && ok=1',
    "npx playwright install $b",
    "원격 의존성에 playwright-core 가 없어",
    "원격에 node 가 없어 브라우저 리비전을 읽지 못한다",
  ])
    assert.ok(script.includes(part), part)
})

test("Gradle 검사는 빌드 설정 해시별 캐시를 쓰고 사용 표시를 갱신하며 오래된 표시만 정리한다", (t) => {
  const repo = tempDir("remote-gradle-", t)
  const files = ["gradlew", "settings.gradle.kts"]
  writeFileSync(join(repo, files[0]), "")
  writeFileSync(join(repo, files[1]), 'rootProject.name = "demo"\n')
  const hash = gradleHash(repo, files)
  assert.ok(hash)
  const script = remoteScript(["./gradlew", "test"], "nonce", { gradleHash: hash, lockHash: null })
  assert.ok(script.includes(`g="$gu/${hash}"`))
  assert.match(script, /touch "\$g\/.orch-last-used"/)
  assert.match(script, /ln -s "\$HOME\/\.gradle\/gradle.properties" "\$g\/gradle.properties"/)
  assert.ok(script.includes('GRADLE_OPTS="${GRADLE_OPTS:+$GRADLE_OPTS }-Dorg.gradle.daemon=false"'))
  assert.ok(script.includes('JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:+$JAVA_TOOL_OPTIONS }-Djava.io.tmpdir=$rt"'))
  const sweep = gradleSweepLine()
  assert.ok(sweep.includes(`-name .orch-last-used -mtime +${GRADLE_STALE_DAYS - 1}`))
  assert.ok(sweep.includes(`find "$1" -mtime +${GRADLE_STALE_DAYS - 1}`))
  assert.ok(remoteScript(["./check.sh"], "nonce", { lockHash: null }).includes(sweep))
})

test("연결이 끊기거나 종료 신호가 오면 원격 셸이 검사 그룹에 신호를 보내도록 구성한다", () => {
  const script = remoteScript(["./check.sh"], "nonce", { lockHash: null })
  assert.match(script, /pp=\$PPID[\s\S]+set -m 2>\/dev\/null\n[^\n]+\n\$s '\.\/check.sh' <\/dev\/null &\np=\$!\nset \+m/)
  for (const [signal, code] of [
    ["HUP", 129],
    ["INT", 130],
    ["TERM", 143],
  ]) {
    assert.ok(script.includes(`trap 'kill -TERM -"$p" 2>/dev/null; exit ${code}' ${signal}`))
  }
  assert.ok(script.includes('while kill -0 "$pp" 2>/dev/null && kill -0 "$p" 2>/dev/null; do sleep 2; done; kill -TERM -"$p"'))
  assert.match(script, /wait "\$p"\ncode=\$\?\nkill "\$w"/)
})

test("검사가 끝나면 남은 검사 그룹을 끄고, 셸이 작업 제어를 켜지 못하면 setsid 로 그룹을 나눈다", () => {
  const script = remoteScript(["./check.sh"], "nonce", { lockHash: null })
  assert.match(script, /code=\$\?\nkill "\$w" 2>\/dev\/null\nkill -TERM -"\$p" 2>\/dev\/null\nprintf/)
  assert.ok(script.includes("case $- in *m*) s=;; *) s=$(command -v setsid);; esac"))
})

test("하위 폴더에만 gradlew 가 있어도 원격 셸이 데몬을 끄고 전용 캐시를 쓴다", (t) => {
  const repo = tempDir("remote-gradle-sub-", t)
  const files = ["package.json", "backend/gradlew", "backend/settings.gradle.kts"]
  mkdirSync(join(repo, "backend"))
  for (const name of files) writeFileSync(join(repo, name), `${name}\n`)
  const hash = gradleHash(repo, files)
  assert.ok(hash)
  const script = remoteScript(["./gradlew", "test"], "nonce", { gradleHash: hash, lockHash: null, dir: "backend" })
  assert.ok(script.includes(`g="$gu/${hash}"`))
  assert.ok(script.includes("GRADLE_USER_HOME=$g"))
  assert.ok(script.includes("-Dorg.gradle.daemon=false"))
  assert.ok(script.includes("-Djava.io.tmpdir=$rt"))
})

test("변경 검사에서 고른 테스트와 타입 검사를 원격 명령에 유지하고 로컬 경로는 뺀다", (t) => {
  const repo = tempDir("remote-tests-args-", t)
  const args = wrappedArgs(["--changed", "--changed-all", "--base", "HEAD"], { node: ["tests/ok.spec.ts"], tsc: true, plugin: false })
  const remote = remoteArgv([process.execPath, join(repo, "scripts/run-tests.ts"), ...args], repo, repo)
  assert.deepEqual(remote, { argv: ["node", "./scripts/run-tests.ts", "--with-tsc", "tests/ok.spec.ts"], dir: "" })
  assert.ok("argv" in remote)
  const script = remoteScript(remote.argv, "nonce", { lockHash: null })
  assert.ok(script.includes("'node' './scripts/run-tests.ts' '--with-tsc' 'tests/ok.spec.ts'"))
  assert.ok(!script.includes(repo) && !script.includes(process.execPath))
})

// 워크트리와 그 밖의 폴더를 만든다. links 는 [링크, 가리키는 곳], files 는 빈 파일이다. 모두 맨 위 폴더 기준이고 워크트리는 wt 다
function linkedTree(t: Parameters<typeof tempDir>[1], files: string[], links: [string, string][]): string {
  const top = realpathSync(tempDir("remote-links-", t))
  for (const name of files) {
    mkdirSync(dirname(join(top, name)), { recursive: true })
    writeFileSync(join(top, name), "")
  }
  for (const [name, target] of links) {
    mkdirSync(dirname(join(top, name)), { recursive: true })
    symlinkSync(target, join(top, name))
  }
  return join(top, "wt")
}

test("워크트리 밖을 가리키는 링크를 지나는 상대 경로는 원격에 그 파일이 없으므로 보내지 않는다", (t) => {
  const wt = linkedTree(
    t,
    ["out/t.ts", "out/node_modules/x/cli.js", "wt/sub/a.ts"],
    [
      ["wt/link", "../out"],
      ["wt/abs", join("/", "bin")],
      ["wt/t.ts", "../out/t.ts"],
      ["wt/sub/hop", "../link"],
    ],
  )
  const reason = (argv: string[], cwd = wt) => (remoteArgv(argv, wt, cwd, "/x/node", "/home/me") as { reason?: string }).reason ?? ""
  for (const [path, ...argv] of [
    ["link/t.ts", "node", "link/t.ts"],
    ["./link/t.ts", "node", "--test", "./link/t.ts"],
    ["link", "node", "run.ts", "link"],
    ["t.ts", "node", "t.ts"],
    ["abs/sh", "abs/sh", "run"],
    ["sub/hop/t.ts", "node", "sub/hop/t.ts"],
    // 밖으로 나간 뒤의 node_modules 는 원격이 준비하지 않는다
    ["link/node_modules/x/cli.js", "node", "link/node_modules/x/cli.js"],
  ]) {
    assert.equal(reason(argv), `상대 경로 ${path} 의 링크가 워크트리 밖을 가리킨다`)
  }
  assert.match(reason(["node", "--config=../out/t.ts"]), /워크트리 밖을 가리킨다/, "= 뒤의 값도 .. 은 본다")
  assert.match(reason(["node", "hop/t.ts"], join(wt, "sub")), /hop\/t\.ts 의 링크/, "하위 폴더에서 부르면 그 폴더를 기준으로 본다")
})

test("링크 글의 .. 은 앞의 링크를 푼 자리에서 풀어, 끝없이 돌지 않고 실제로 여는 파일로 판단한다", (t) => {
  const wt = linkedTree(
    t,
    ["out/t.ts", "out/x", "out/inner/a", "wt/t.ts"],
    [
      ["wt/deep", "../out/inner"],
      // 글자로만 풀면 자기 자신(wt/x)과 워크트리(wt)다. 실제로는 out/x 와 out 이다
      ["wt/x", "deep/../x"],
      ["wt/up", "deep/.."],
    ],
  )
  for (const path of ["x", "up/t.ts"]) assert.deepEqual(remoteArgv(["node", path], wt, wt, "/x/node", "/home/me"), { reason: `상대 경로 ${path} 의 링크가 워크트리 밖을 가리킨다` })
})

test("워크트리 안을 가리키는 링크, 없는 파일, 옵션 값, glob, 파일이 아닌 낱말은 그대로 원격으로 보낸다", (t) => {
  const wt = linkedTree(
    t,
    ["out/t.ts", "wt/sub/a.ts"],
    [
      ["wt/link", "../out"],
      ["wt/in", "sub"],
      ["wt/back", "../wt/sub"],
      ["wt/broken", "../nowhere"],
      ["wt/gradle", "../out/t.ts"],
    ],
  )
  for (const argv of [
    ["node", "in/a.ts", "back/a.ts", "sub/a.ts"],
    ["node", "link/none.ts", "broken", "none.ts"],
    ["node", "--config=link/t.ts", "sub/a.ts"],
    ["node", "--test", "link/*.ts"],
    // 첫 조각에 / 가 없으면 실행기가 PATH 에서 찾는다. 같은 이름의 링크를 쓰지 않는다
    ["gradle", "test"],
  ]) {
    assert.deepEqual(remoteArgv(argv, wt, wt, "/x/node", "/home/me"), { argv, dir: "" })
  }
})

test("node_modules 가 워크트리 밖을 가리켜도 원격이 따로 준비하므로 그 안의 명령을 원격으로 보낸다", (t) => {
  const wt = linkedTree(
    t,
    ["main/node_modules/x/cli.js", "store/y/cli.js", "wt/web/a.ts", "wt/loop/a.ts"],
    [
      ["main/node_modules/.bin/x", "../x/cli.js"],
      ["wt/node_modules", "../main/node_modules"],
      ["wt/web/node_modules/y", "../../../store/y"],
      ["wt/tools", "node_modules/.bin"],
      ["wt/site", "web"],
      ["wt/web/x.js", "../tools/x"],
    ],
  )
  for (const [cwd, ...argv] of [
    ["", "node_modules/.bin/x", "run"],
    ["", "node", "./node_modules/x/cli.js"],
    // pnpm 처럼 폴더는 워크트리에 있고 패키지만 밖의 저장소를 가리킨다
    ["", "node", "web/node_modules/y/cli.js"],
    ["web", "node", "node_modules/y/cli.js"],
    // 워크트리 안의 링크가 node_modules 를 거친다
    ["", "tools/x"],
    ["", "node", "site/node_modules/y/cli.js"],
    ["web", "node", "x.js"],
  ]) {
    assert.deepEqual(remoteArgv(argv, wt, join(wt, cwd), "/x/node", "/home/me"), { argv, dir: cwd })
  }
})

test("원격 검사 결과는 성공, 테스트 실패, 명령을 찾지 못한 경우의 종료 코드를 보존한다", (t) => {
  const dir = tempDir("remote-tests-exit-", t)
  const log = join(dir, "node.log")
  writeFileSync(log, "✔ 통과한 테스트\n✖ failing tests:\nAssertionError [ERR_ASSERTION]: 1 == 2\n")
  assert.match(remoteLog(log).join("\n"), /원격 로그 node\.log:[\s\S]+✖ failing tests:[\s\S]+AssertionError/)
  for (const code of [exitCode(2, 0), exitCode(1, 1), 127]) {
    assert.deepEqual(judge(code, true, code), { kind: "result", code })
  }
})

test("원격 실행 기록에는 긴 명령의 앞부분과 전체 길이만 남기고 짧은 명령은 그대로 남긴다", () => {
  assert.equal(shortCommand(["node", "a.spec.ts"]), "node a.spec.ts")
  assert.equal(shortCommand(["x".repeat(500)]), "x".repeat(500))
  assert.equal(shortCommand(["x".repeat(20_000)]), `${"x".repeat(500)}… (전체 20000자)`)
})

// 하위 폴더의 의존성(remote.deps). 셸 본문을 실제로 돌린 확인은 PR 본문에 적고, 여기서는 판단과 본문 구성을 본다
const WEB: Deps = { dir: "web", manager: "pnpm", hash: "abc", version: "12.25.1" }

function webRepo(t: Parameters<typeof tempDir>[1], files: Record<string, string>): string {
  const repo = tempDir("remote-web-", t)
  mkdirSync(join(repo, "web"))
  for (const [name, body] of Object.entries(files)) writeFileSync(join(repo, name), body)
  return repo
}

const planOf = (repo: string, dirs = ["web"]) => depsPlan(repo, dirs, (path) => existsSync(join(repo, path)))

test("remote.deps 가 없거나 비었으면 원격 셸 본문은 기록한 본문과 한 글자도 다르지 않다", () => {
  // 본문을 일부러 바꿨을 때만 새로 만든다. 지금 값은 node_modules 없이 남은 의존성 캐시 폴더를 다시 채우게 바꾼 본문이다
  const before = [
    [{ lockHash: null }, "0a41b46462df0b9d2ddb34b17c6b153e9c6bd0730d93fa387cc21ca923348af4"],
    [{ lockHash: "f00", node: "22" }, "cab2ed5a3d5e8944ce522730e8475f3941f103e5cbf155e5085606fd1ed84e56"],
    [{ lockHash: "f00", node: "22", jdk: "21", browsers: ["chromium"], gradleHash: "h1", dir: "sub" }, "05293900677a4c1523141125a6c0d380bffe7178d78c9964e920aacabc986de0"],
  ] as const
  for (const [opts, sha] of before) {
    for (const deps of [undefined, []]) {
      const script = remoteScript(["./check.sh"], "nonce", { ...opts, browsers: [...("browsers" in opts ? opts.browsers : [])], deps })
      assert.equal(createHash("sha256").update(script).digest("hex"), sha, JSON.stringify(opts))
    }
  }
})

test("remote.deps 폴더의 lock 파일로 npm 과 pnpm 을 구분하고 packageManager 의 버전을 읽는다", (t) => {
  const repo = webRepo(t, {
    "web/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "web/package.json": '{"packageManager":"pnpm@12.25.1+sha512.abc"}',
    "package-lock.json": "{}",
    "package.json": "{}",
  })
  const [web, root] = planOf(repo, ["web", "."])
  assert.ok("manager" in web && "manager" in root)
  assert.deepEqual([web.dir, web.manager, web.version], ["web", "pnpm", "12.25.1"])
  assert.deepEqual([root.dir, root.manager, root.version], [".", "npm", undefined])
  assert.equal(
    root.hash,
    lockHash(repo, () => true),
  )
  writeFileSync(join(repo, "web/pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# changed\n")
  const [changed] = planOf(repo)
  assert.ok("manager" in changed && changed.hash !== web.hash, "lock 이 바뀌면 다른 캐시를 쓴다")
})

test("lock 파일이 없거나 모르는 종류거나 둘이거나 packageManager 와 어긋나면 이유를 낸다", (t) => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ "web/package.json": "{}" }, /lock 파일\(package-lock\.json 이나 pnpm-lock\.yaml\)이 없다/],
    [{ "web/package.json": "{}", "web/yarn.lock": "" }, /yarn\.lock 은 지원하지 않는다/],
    [{ "web/package.json": "{}", "web/package-lock.json": "{}", "web/pnpm-lock.yaml": "" }, /함께 있어/],
    [{ "web/package.json": '{"packageManager":"yarn@4.0.0"}', "web/pnpm-lock.yaml": "" }, /packageManager "yarn@4\.0\.0" 가 pnpm-lock\.yaml 과 맞지 않/],
    [{ "web/package.json": '{"devEngines":{"packageManager":{"name":"pnpm","version":"^12.0.0"}}}', "web/pnpm-lock.yaml": "" }, /정확한 버전이 아니다/],
    [{ "web/pnpm-lock.yaml": "" }, /package\.json 이나 pnpm-lock\.yaml 을 읽지 못했다/],
  ]
  for (const [files, reason] of cases) {
    const [one] = planOf(webRepo(t, files))
    assert.ok("error" in one, JSON.stringify(files))
    assert.match(one.error, reason)
  }
})

test("packageManager 가 없으면 devEngines.packageManager 의 버전을 읽고, 둘 다 있으면 packageManager 를 따른다", (t) => {
  const engine = '"devEngines":{"packageManager":{"name":"pnpm","version":"12.25.1","onFail":"download"}}'
  for (const [body, version] of [
    [`{${engine}}`, "12.25.1"],
    [`{"packageManager":"pnpm@12.20.0",${engine}}`, "12.20.0"],
  ]) {
    const [one] = planOf(webRepo(t, { "web/pnpm-lock.yaml": "", "web/package.json": body }))
    assert.equal("version" in one && one.version, version)
  }
})

test("맥에서 이미 아는 설치할 수 없는 폴더는 원격으로 보내지 않고, 기록에 남을 이유에 폴더와 원인을 적는다", () => {
  assert.equal(depsFailure([WEB]), null)
  assert.deepEqual(depsFailure([WEB, { dir: "docs", error: "lock 파일이 없다" }]), {
    kind: "unavailable",
    reason: "원격 준비가 실패했다(종료 코드 70). 설정의 remote.deps 폴더 docs: lock 파일이 없다",
  })
})

test("설치할 수 없는 폴더가 하나라도 있으면 아무것도 설치하지 않고 폴더와 이유를 내며 70 으로 끝난다", () => {
  const script = remoteScript(["./check.sh"], "nonce", { lockHash: null, deps: [WEB, { dir: "docs", error: "lock 파일이 없다" }] })
  assert.match(script, new RegExp(`remote\\.deps 폴더 docs: lock 파일이 없다' >&2; exit ${SETUP_FAILED}; \\}`))
  assert.doesNotMatch(script, /pnpm install|pm install/)
})

test("pnpm 폴더는 있는지, 버전이 같은지 본 뒤 lock 별 store 로 폴더 안에 설치하고, 어느 단계가 실패해도 이유와 70 으로 끝난다", () => {
  const script = remoteScript(["pnpm", "--dir", "web", "test"], "nonce", { lockHash: "ignored", deps: [WEB] })
  const steps = [
    `원격에 pnpm 이 없다(remote.deps 의 web 에 필요하다)' >&2; exit ${SETUP_FAILED}`,
    "pv=$(cd 'web' && pm --version 2>/dev/null)",
    '[ "$pv" = \'12.25.1\' ] || { echo "heavy-slot: 원격 pnpm $pv 가 ',
    'touch "$pc/.orch-last-used"',
    "(cd 'web' && pm install --frozen-lockfile --ignore-scripts --prefer-offline --store-dir \"$pc/store\" >&2)",
    `원격 의존성 설치가 실패했다(web, pnpm)' >&2; exit ${SETUP_FAILED}`,
    "orch-remote: %s start",
  ]
  const at = steps.map((step) => script.indexOf(step))
  assert.ok(!at.includes(-1), `본문에 없는 단계: ${steps[at.indexOf(-1)]}`)
  assert.deepEqual(
    at,
    [...at].sort((a, b) => a - b),
  )
  assert.ok(script.includes('pc="$HOME/.cache/orch-remote/packages/pnpm-abc"'))
  // pnpm 과 corepack 이 원격에 다른 버전을 내려받지 않게 한다
  assert.match(script, /pm\(\) \{ COREPACK_ENABLE_NETWORK=0 npm_config_manage_package_manager_versions=false pnpm_config_pm_on_fail=ignore pnpm/)
  assert.doesNotMatch(script, /orch-remote\/deps\/|ln -s/, "remote.deps 가 있으면 node_modules 를 링크하지 않는다")
  assert.match(script, /orch-remote\/packages" -mindepth 2 -maxdepth 2 -name \.orch-last-used -mtime \+13/)
})

test("npm 폴더도 링크 대신 폴더 안에 설치하고, packageManager 가 없으면 pnpm 버전을 비교하지 않는다", () => {
  const script = remoteScript(["x"], "nonce", {
    lockHash: null,
    deps: [
      { dir: ".", manager: "npm", hash: "n1" },
      { dir: "web", manager: "pnpm", hash: "p1" },
    ],
  })
  assert.ok(script.includes("(cd '.' && npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --cache \"$pc/cache\" </dev/null >&2)"))
  assert.ok(script.includes("packages/npm-n1") && script.includes("packages/pnpm-p1"))
  assert.doesNotMatch(script, /\[ "\$pv" = /)
})

test("브라우저 리비전은 remote.deps 폴더의 playwright-core 에서 읽고, 실패 문구에 찾은 폴더를 적는다", () => {
  const script = remoteScript(["x"], "nonce", { lockHash: null, browsers: ["chromium"], deps: [WEB, { dir: "e2e", manager: "npm", hash: "n" }] })
  for (const part of [
    "for q in 'web' 'e2e'; do",
    '"$q/node_modules/@playwright/test/../../playwright/../playwright-core"',
    '"$q"/node_modules/.pnpm/playwright-core@*/node_modules/playwright-core',
    "pj=$core/browsers.json",
    "0) pb=$core/.local-browsers;;",
    "remote.deps 의 web, e2e 에서 찾았다",
    "리비전은 $core 에서 읽었다",
  ])
    assert.ok(script.includes(part), part)
  assert.ok(script.indexOf("pm install") < script.indexOf("cores="), "설치한 뒤에 찾는다")
  assert.doesNotMatch(script, /pj=node_modules/)
})

test("npm 폴더만 있으면 pnpm 이 없는 원격에서도 돌도록 pnpm 의 버전을 묻지 않는다", () => {
  const script = remoteScript(["x"], "nonce", { lockHash: null, deps: [{ dir: "web", manager: "npm", hash: "n1" }] })
  assert.doesNotMatch(script, /pm --version/)
})

test("맨 위 폴더를 remote.deps 에 적어도 그 lock 을 보내는 파일 이름 그대로 찾는다", (t) => {
  const repo = webRepo(t, { "package.json": "{}", "package-lock.json": "{}" })
  const sent = ["package.json", "package-lock.json"]
  const [root] = depsPlan(repo, ["."], (path) => sent.includes(path))
  assert.ok("manager" in root, JSON.stringify(root))
  assert.equal(root.manager, "npm")
})

test("미룬 표준 오류는 열 때 온 순서대로 한 번만 내고, 연 뒤에는 바로 낸다", () => {
  const shown: string[] = []
  const out = heldOutput((text) => shown.push(text))
  out.write("a")
  out.write("b")
  assert.deepEqual(shown, [])
  out.open()
  out.open()
  out.write("c")
  assert.deepEqual(shown, ["a", "b", "c"])
})

test("git 을 돌리지 못했거나 답이 잘렸으면 빈 목록으로 보내지 않고 까닭을 담아 오류를 낸다", (t) => {
  const repo = tempDir("remote-no-git-", t)
  // spawnSync 는 실행 파일이 없거나 출력이 한도를 넘으면 status 를 null 로 내고 stderr 를 비운다
  const broken = () => ({ status: null, stdout: "", stderr: "", error: new Error("spawnSync git ENOENT") })
  assert.throws(() => packList(repo, broken), /보낼 파일을 읽지 못했다: .*ENOENT/)
})

test("이름 끝이 같은 다른 폴더의 파일을 보내도, 읽지 못한 하위 모듈이 빠진 것을 알린다", (t) => {
  const repo = tempDir("remote-same-tail-", t)
  for (const dir of ["sub", "lib/sub"]) mkdirSync(join(repo, dir), { recursive: true })
  for (const name of ["sub/u.txt", "lib/sub/a.txt"]) writeFileSync(join(repo, name), "x")
  assert.throws(() => packList(repo, () => ({ status: 0, stdout: "lib/sub/a.txt\0sub\0", stderr: "" })), /^Error: sub 폴더에 파일이 있지만 \.git 이 없어/)
})

test("보낼 파일의 순서만 다르면 Gradle 캐시를 다시 받지 않는다", (t) => {
  // git ls-files -co 는 추적하지 않는 파일을 먼저 낸다. 새 빌드 파일을 git add 하면 내용이 같아도 순서가 바뀐다
  const repo = tempDir("remote-gradle-order-", t)
  const files = ["app.gradle", "build.gradle", "gradlew"]
  for (const name of files) writeFileSync(join(repo, name), name)
  assert.equal(gradleHash(repo, ["build.gradle", "gradlew", "app.gradle"]), gradleHash(repo, files))
})

test("검사의 두 자리와 세 자리 종료 코드도 연결 끊김이 아니라 검사 결과로 읽는다", () => {
  for (const code of [10, 137]) {
    const reader = markerReader("n7", () => {})
    reader.feed(`orch-remote: n7 start\norch-remote: n7 exit ${code}\n`)
    assert.deepEqual(judge(code, reader.started(), reader.exitCode()), { kind: "result", code })
  }
})

test("ssh 는 암호를 묻느라 멈추지 않고, 조용히 끊긴 연결을 1분 안에 알아채며, 설정한 호스트에 셸 본문 하나만 보낸다", () => {
  const argv = sshArgv("homeserver", 'echo "$x"\nexit 3')
  assert.equal(argv[0], "ssh")
  assert.deepEqual(argv.slice(-2), ["homeserver", "sh -c 'echo \"$x\"\nexit 3'"])
  const options = argv.slice(1, -2)
  const value = (key: string) => options.find((one, i) => options[i - 1] === "-o" && one.startsWith(`${key}=`))?.slice(key.length + 1)
  assert.equal(value("BatchMode"), "yes")
  // 사용자의 ssh 설정이 터미널을 붙이면 표준 오류가 표준 출력에 섞여 끝 표시를 읽지 못한다
  assert.ok(options.includes("-T"))
  assert.ok(Number(value("ConnectTimeout")) <= 60)
  assert.ok(Number(value("ServerAliveInterval")) * Number(value("ServerAliveCountMax")) <= 60)
})

// 저장소 위치만 묻는 git 에 답한다. 다른 명령은 띄우지 않고 거절한다
const fakeGit = <T>(action: () => T): T =>
  withRun(
    repoGit(() => ({ code: 127, stdout: "", stderr: "테스트는 프로세스를 띄우지 않는다\n", timedOut: false })),
    action,
  )

function gitRepo(t: Parameters<typeof tempDir>[1]): string {
  const repo = realpathSync(tempDir("remote-repo-", t))
  mkdirSync(join(repo, ".git"))
  return repo
}

test("ORCH_DIR 로 다른 설정을 가리켜도 저장소 기본 설정의 호스트로만 보낸다", (t) => {
  const repo = gitRepo(t)
  for (const [dir, host] of [
    [".orch", "homeserver"],
    ["other", "elsewhere"],
  ]) {
    mkdirSync(join(repo, dir))
    writeFileSync(join(repo, dir, "config.json"), JSON.stringify({ remote: { host, commands: ["check"] } }))
  }
  const before = process.env.ORCH_DIR
  t.after(() => {
    if (before === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = before
  })
  process.env.ORCH_DIR = join(repo, "other")
  assert.equal(fakeGit(() => loadRemote(repo)).remote?.host, "homeserver")
})

test("실제 호스트를 읽지 못해도 어디로 보냈는지 기록에 별칭을 남긴다", (t) => {
  const repo = gitRepo(t)
  const hostname = (found: string | null) => fakeGit(() => recordBase(repo, "homeserver", found, ["./check.sh"])).hostname
  assert.deepEqual([hostname(null), hostname("h.example")], ["homeserver", "h.example"])
})

test("원격 실행 기록을 쓰지 못해도 검사 결과를 잃지 않고 이유만 알린다", (t) => {
  const repo = gitRepo(t)
  // 기록 폴더가 있을 자리에 파일이 있다
  writeFileSync(join(repo, ".orch"), "")
  const shown: string[] = []
  const stderr = t.mock.method(process.stderr, "write", (text: string) => shown.push(text) > 0)
  try {
    fakeGit(() => record(repo, { ...recordBase(repo, "homeserver", null, ["./check.sh"]), result: "passed", code: 0 }))
  } finally {
    stderr.mock.restore()
  }
  assert.match(shown.join(""), /원격 실행 기록을 남기지 못했다: ./)
})

const reasonOf = (...argv: string[]) => (remoteArgv(argv, "/w/tree", "/w/tree", "/x/node", "/home/me") as { reason?: string }).reason ?? ""

test("인자나 셸 글 가운데에 붙은 홈 폴더와 워크트리 경로도 찾아 원격으로 보내지 않는다", () => {
  assert.equal(reasonOf("node", "--import", "file:///home/me/loader.mjs", "t.ts"), "명령의 글 안에 맥 경로 /home/me 가 있다")
  assert.equal(reasonOf("bash", "-c", "cc -rpath/w/tree/lib a.c"), "명령의 글 안에 맥 경로 /w/tree 가 있다")
})

test("하위 폴더의 절대 링크가 워크트리 안의 링크를 거쳐 밖으로 나가도 원격으로 보내지 않는다", (t) => {
  const wt = linkedTree(t, ["out/t.ts", "wt/sub/a.ts"], [["wt/link", "../out"]])
  symlinkSync(join(wt, "link"), join(wt, "sub", "hop"))
  assert.deepEqual(remoteArgv(["node", "sub/hop/t.ts"], wt, wt, "/x/node", "/home/me"), { reason: "상대 경로 sub/hop/t.ts 의 링크가 워크트리 밖을 가리킨다" })
})

test("셸 글에서 따옴표나 연산자에 바로 붙은 맥 경로도 찾아, 원격에 없는 파일로 검사가 실패하지 않게 한다", () => {
  for (const [text, path] of [
    ['node "/opt/t.ts"', "/opt/t.ts"],
    ["node '/opt/t.ts'", "/opt/t.ts"],
    ["node `/opt/pick.sh`", "/opt/pick.sh"],
    ["CONF=/opt/c.json node t.ts", "/opt/c.json"],
    ["PATH=tools:/opt/tools node t.ts", "/opt/tools"],
    ["true;/opt/run.sh", "/opt/run.sh"],
    ["true&&/opt/run.sh", "/opt/run.sh"],
    ["cat a.txt|/opt/run.sh", "/opt/run.sh"],
    ["(/opt/run.sh)", "/opt/run.sh"],
    ["node t.ts </opt/in.txt", "/opt/in.txt"],
    ["ls {/opt/a,b}", "/opt/a"],
    ["ls {a,/opt/b}", "/opt/b"],
    ["curl -d @/opt/body.json localhost", "/opt/body.json"],
    // 이름 가운데에 bin 이 있거나 dev 로 시작할 뿐, 원격에도 있는 운영체제 폴더가 아니다
    ["/opt/bin/run.sh", "/opt/bin/run.sh"],
    ["node /devtools/t.ts", "/devtools/t.ts"],
  ]) {
    assert.match(reasonOf("bash", "-c", text), new RegExp(`맥 경로 ${path}\\S* 가 있다$`), text)
  }
  assert.match(reasonOf("bash", "-c", 'node "${HOME}/t.ts"'), /홈 폴더/)
})

test("셸 글에서 따옴표, 등호, 연산자, 한 글자 옵션에 바로 붙은 .. 도 워크트리 밖을 가리키면 보내지 않는다", () => {
  for (const text of [
    'node "../o/t.ts"',
    "node '../o/t.ts'",
    "node `../o/pick.sh`",
    "node t.ts --out=../o",
    "PATH=tools:../o node t.ts",
    "node a.ts&../o/run.sh",
    "cat a.txt|../o/run.sh",
    "(../o/run.sh)",
    "node t.ts <../o/in.txt",
    "node t.ts >../o/out.txt",
    "ls {../o,b}",
    "ls {a,../o}",
    "cc -I../o a.c",
  ]) {
    assert.match(reasonOf("bash", "-c", text), /^명령의 글 안의 \.\.\/o\S* 가 워크트리 밖을 가리킬 수 있다$/, text)
  }
})

test("셸 글의 cd 가 뒤 명령에 듣는지 알 수 없으면, 옮긴 셈 치고 .. 을 워크트리 안으로 읽지 않는다", () => {
  for (const text of [
    // 앞이 실패하면 cd 를 건너뛴다
    "false && cd sub && ls || true; node ../t.ts",
    // 뒤에서 도는 묶음과 파이프, 명령 치환 안의 cd 는 바깥 폴더를 바꾸지 않는다
    "true && cd sub && ls & node ../t.ts",
    "cd sub|cat && node ../t.ts",
    "cd sub | cat && node ../t.ts",
    "echo `true; cd sub; ls`; node ../t.ts",
    "{ true; cd sub; } | cat; node ../t.ts",
    // 옮긴 것이 아니거나 앞 폴더로 돌아간다
    "echo cd sub && node ../t.ts",
    "cd sub && cd - && node ../t.ts",
  ]) {
    assert.equal(reasonOf("bash", "-c", text), "명령의 글 안의 ../t.ts 가 워크트리 밖을 가리킬 수 있다", text)
  }
})

test("셸 글 가운데의 인자 없는 cd 도 홈 폴더로 옮기는 것으로 보고 원격으로 보내지 않는다", () => {
  for (const text of ["ls; cd; node t.ts", "ls\ncd\nnode t.ts", "true && cd && node t.ts"]) assert.equal(reasonOf("bash", "-c", text), "명령의 글이 홈 폴더로 옮긴다", text)
})

test("remote.deps 의 어느 준비 단계가 실패해도 검사를 시작하지 않고 70 으로 끝난다", () => {
  const script = remoteScript(["x"], "nonce", { lockHash: null, deps: [WEB, { dir: "e2e", manager: "npm", hash: "n1" }] })
  const lines = script.slice(0, script.indexOf("orch-remote: %s start")).split("\n")
  for (const step of [
    "command -v pnpm >/dev/null 2>&1",
    "pv=$(cd 'web' && pm --version 2>/dev/null)",
    "[ \"$pv\" = '12.25.1' ]",
    '{ mkdir -p "$pc" && touch "$pc/.orch-last-used"; }',
    "(cd 'web' && pm install",
    "command -v npm >/dev/null 2>&1",
    "(cd 'e2e' && npm ci",
  ]) {
    const line = lines.find((one) => one.startsWith(step)) ?? ""
    assert.match(line, new RegExp(` \\|\\| \\{ echo [^;]+ >&2; exit ${SETUP_FAILED}; \\}$`), step)
  }
})

test("remote.deps 폴더가 여럿이면 폴더마다 찾은 playwright-core 를 모두 확인하고, 하나도 없으면 70 으로 끝난다", () => {
  const script = remoteScript(["x"], "nonce", { lockHash: null, browsers: ["chromium"], deps: [WEB, { dir: "e2e", manager: "npm", hash: "n" }] })
  for (const part of [
    // 앞 폴더에서 찾은 것이 남으면 뒤 폴더의 .pnpm 을 보지 않는다
    "for q in 'web' 'e2e'; do\n  hit=\n",
    '[ -n "$hit" ] || for x in "$q"/node_modules/.pnpm/',
    'hit="$hit $x"; done\n  cores="$cores $hit"\ndone',
    '[ -n "$(echo $cores)" ] || { echo ',
    "for core in $cores; do\npj=$core/browsers.json\n",
  ])
    assert.ok(script.includes(part), part)
})

test("셸이 아닌 명령의 인자 가운데에 든 워크트리 밖 절대경로를 찾아 원격으로 보내지 않는다", () => {
  for (const argv of [
    ["node", "--import", "file:///opt/loader.mjs", "t.ts"],
    ["gcc", "-I/opt/include", "a.c"],
    ["java", "-cp", "lib/a.jar:/opt/lib/b.jar", "T"],
    ["java", "-cp", "/w/tree/a.jar:/opt/lib/b.jar", "T"],
    ["node", "--import=file:///opt/loader.mjs", "t.ts"],
    ["env", "CLASSPATH=lib/a.jar:/opt/lib/b.jar", "java", "T"],
    ["gcc", "-Wl,-rpath,/opt/lib", "a.c"],
    ["javac", "@/opt/args.txt"],
    // 옵션을 모은 값은 받는 쪽이 공백에서 나눈다
    ["env", "NODE_OPTIONS=--no-warnings --import /opt/loader.mjs", "node", "t.ts"],
  ]) {
    assert.match(reasonOf(...argv), /^인자 .* 에 맥 경로 (file:\/\/\/|\/opt\/\S+) 가 있다$/, argv.join(" "))
  }
})

test("셸이 아닌 명령의 인자는 이어 붙인 조각마다 .. 을 보고, 워크트리 밖을 가리키면 보내지 않는다", () => {
  for (const argv of [
    ["node", "--x=a:../../o", "t.ts"],
    ["java", "-cp", "lib/a.jar:../o/b.jar", "T"],
    ["java", "-cp", "/w/tree/a.jar:../../o/b.jar", "T"],
    ["java", "-cp", "/w/tree/lib/a.jar:../o/b.jar", "T"],
    ["java", "-cp", "a.jar:/usr/bin/../../opt/b.jar", "T"],
    ["gcc", "-I../o", "a.c"],
    ["gcc", "-Wl,-rpath,../o", "a.c"],
  ]) {
    assert.match(reasonOf(...argv), /^인자 .* 에 워크트리 밖을 가리키는 \S*\.\.\/\S+ 가 있다$/, argv.join(" "))
  }
  // 운영체제 폴더로 시작해도 뒤에 다른 글이 붙었거나 .. 로 나가면 보내지 않는다
  for (const value of ["/usr/bin/a.jar:/opt/b.jar", "/bin/sh /opt/run.sh", "/bin/sh ../run.sh", "/usr/bin/../../opt/run.sh"]) assert.notEqual(reasonOf("env", `RUN=${value}`, "./check.sh"), "", value)
  // 앞의 경로만 바꾸고 뒤의 조각은 그대로 둔다. 하위 폴더에서는 ../ 가 워크트리 안이다
  const convert = (value: string) => remoteArgv(["java", "-cp", value, "T"], "/w/tree", "/w/tree/sub", "/x/node", "/home/me")
  assert.deepEqual(convert("/w/tree/sub/a.jar:../b.jar:c/../d.jar"), { argv: ["java", "-cp", "./a.jar:../b.jar:c/../d.jar", "T"], dir: "sub" })
  assert.deepEqual(convert("a.jar:../b.jar"), { argv: ["java", "-cp", "a.jar:../b.jar", "T"], dir: "sub" })
})

test("경로가 아닌 글과 원격에도 있는 운영체제 폴더의 경로가 든 인자는 그대로 원격으로 보낸다", () => {
  for (const argv of [
    ["node", "t.ts", "https://example.com/a", "--base-url=http://localhost:3000/a?next=/home"],
    ["node", "--test", "src/**/*.ts", "src/{a,b}/t.ts", "src/@(a|b)/t.ts", "app/[slug]/t.ts", "app/(group)/t.ts"],
    ["node", "--test", "--test-name-pattern=GET /api/users", 'renders "/about" page', "imports ../x"],
    ["npx", "playwright", "test", "--grep=^/foo|/bar$", "--grep=(?:/foo|/bar)/", "--grep=a[:/]b", "--grep=(/foo|/bar)"],
    ["git", "log", "--format=%h/%s", "main..HEAD", "HEAD:src/a.ts"],
    ["node", "t.ts", "--out=/dev/null", "/usr/bin/env", "--path=bin:/usr/bin/env"],
  ]) {
    assert.deepEqual(remoteArgv(argv, "/w/tree", "/w/tree", "/x/node", "/home/me"), { argv, dir: "" }, argv.join(" "))
  }
})

test("저장소의 검사 명령과 설정 문서의 예는 전처럼 원격으로 보낸다", () => {
  for (const argv of [
    ["node", "scripts/run-tests.ts", "--concurrency", "4"],
    ["node", "scripts/run-tests.ts", "--with-tsc", "skills/orch/scripts/slot/remote-run.spec.ts"],
    ["node", "scripts/run-tests.ts", "--shard", "1/2"],
    ["./check.sh"],
    ["scripts/verify.sh", "backend"],
    ["pnpm", "--dir", "web", "run", "test:browser"],
    ["env", "CI=1", "npm", "run", "test:browser", "--", "--project=chromium"],
    ["./gradlew", ":backend:test", "--tests", "com.example.*Test", "-Dorg.gradle.jvmargs=-Xmx2g -XX:+UseG1GC"],
  ]) {
    assert.deepEqual(remoteArgv(argv, "/w/tree", "/w/tree", "/x/node", "/home/me"), { argv, dir: "" }, argv.join(" "))
  }
})
