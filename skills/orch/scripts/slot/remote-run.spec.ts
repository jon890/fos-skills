// 원격 셸의 명령 구성과 전송 목록을 함수로 확인한다. 원격 실행 결과와 로컬 전환은 remote-run-flow.spec.ts 가 확인한다.
import assert from "node:assert/strict"
import { unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { GRADLE_STALE_DAYS, SETUP_FAILED, gradleHash, gradleSweepLine, judge, lockHash, packList, remoteArgv, remoteScript, shortCommand } from "./remote-run.ts"
import { exitCode, remoteLog, wrappedArgs } from "../../../../scripts/run-tests.ts"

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
  assert.equal(lockHash(repo), null)
  writeFileSync(join(repo, "package.json"), "{}\n")
  writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n')
  const hash = lockHash(repo)
  assert.match(hash ?? "", /^[0-9a-f]{64}$/)
  const script = remoteScript(["./check.sh"], "nonce", { lockHash: hash })
  assert.ok(script.includes(`c="$HOME/.cache/orch-remote/deps/${hash}"`))
  assert.match(script, /if \[ ! -d "\$c\/node_modules" \]; then[\s\S]+cp package.json package-lock.json[\s\S]+npm ci --ignore-scripts --no-audit --no-fund/)
  assert.match(script, /mkdir "\$c" 2>\/dev\/null && mv "\$t\/node_modules" "\$c\/node_modules"[\s\S]+ln -s "\$c\/node_modules" node_modules[\s\S]+'\.\/check.sh'/)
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
  assert.match(script, /pp=\$PPID[\s\S]+set -m\n'\.\/check.sh' <\/dev\/null &\np=\$!\nset \+m/)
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
