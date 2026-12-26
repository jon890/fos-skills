// 원격 셸의 명령 구성과 전송 목록을 함수로 확인한다. 원격 실행 결과와 로컬 전환은 remote-run-flow.spec.ts 가 확인한다.
// runRemote 가 띄우는 git, tar, ssh 는 node:child_process 를 바꿔 가짜로 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test, type TestContext } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import {
  GRADLE_STALE_DAYS,
  SETUP_FAILED,
  depsFailure,
  depsPlan,
  gradleHash,
  gradleSweepLine,
  judge,
  lockHash,
  packList,
  remoteArgv,
  remoteScript,
  runRemote,
  shortCommand,
  sshHostname,
} from "./remote-run.ts"
import type { Deps, RunResult } from "./remote-run.ts"
import { remoteSettings } from "../core/remote.ts"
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

// 가짜 ssh. 원격이 낸 표준 오류(remote)와 끝(close, error)을 테스트가 정한다
class FakeSsh extends EventEmitter {
  pid = 71_000
  stdin = new PassThrough()
  stderr = new PassThrough()
  // 원격 셸 본문에 든 난수로 끝 표시 한 줄을 만든다
  mark: (word: string) => string
  constructor(script: string) {
    super()
    const nonce = /n='\\''([0-9a-f]+)'\\''/.exec(script)?.[1]
    this.mark = (word) => `orch-remote: ${nonce} ${word}`
  }
  async finish(remote: string, code: number | null, signal: NodeJS.Signals | null = null): Promise<void> {
    this.stderr.end(remote)
    if (remote) await new Promise((resolve) => this.stderr.once("end", resolve))
    this.emit("close", code, signal)
  }
}

type Host = { git?: number; tar?: number; files?: Record<string, string>; remote?: Record<string, unknown>; dir?: string; quiet?: boolean; guard?: (argv: string[]) => string[] }

// runRemote 를 부른다. 묶기 전에 끝나면 ssh 가 없다
function send(t: TestContext, { git = 0, tar = 0, files = { "check.sh": "exit 0" }, remote = {}, dir = "", quiet, guard }: Host = {}) {
  const repo = tempDir("remote-send-", t)
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(repo, name, ".."), { recursive: true })
    writeFileSync(join(repo, name), body)
  }
  const shown: string[] = []
  const started: { argv: string[]; options: { stdio?: unknown; detached?: boolean }; ssh: FakeSsh }[] = []
  const tars: { args: string[]; input: string }[] = []
  t.mock.method(childProcess, "spawnSync", (command: string, args: string[], opts: { input: string }) => {
    if (command === "git") return { status: git, stdout: Object.keys(files).join("\0"), stderr: "git: broken" }
    assert.equal(command, "tar")
    tars.push({ args, input: opts.input })
    return { status: tar, stdout: Buffer.from("packed"), stderr: Buffer.from("tar: broken") }
  })
  t.mock.method(childProcess, "spawn", (command: string, args: string[], options: object) => {
    const ssh = new FakeSsh(args.at(-1) ?? "")
    started.push({ argv: [command, ...args], options, ssh })
    return ssh
  })
  syncBuiltinESMExports()
  t.mock.method(process.stderr, "write", (text: string) => (shown.push(text), true))
  const spawned: unknown[] = []
  let done: Promise<RunResult>
  try {
    const settings = remoteSettings({ host: "homeserver", commands: ["check"], ...remote })
    assert.ok(settings)
    done = runRemote(repo, settings, ["./check.sh"], dir, (child) => spawned.push(child), guard, quiet)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  return { done, started, tars, spawned, shown, repo }
}

// 표준 오류를 낸 뒤 끝난 원격의 결과와 화면에 낸 글
async function ended(t: TestContext, remote: (ssh: FakeSsh) => string, code: number | null, host: Host = {}, signal: NodeJS.Signals | null = null) {
  const run = send(t, host)
  const { ssh } = run.started[0]
  const write = t.mock.method(process.stderr, "write", (text: string) => (run.shown.push(text), true))
  try {
    await ssh.finish(remote(ssh), code, signal)
    return { result: await run.done, shown: run.shown.join("") }
  } finally {
    write.mock.restore()
  }
}

test("원격 실행은 보낼 파일을 묶어 ssh 의 표준 입력으로 넘기고, 지킴이로 감싼 ssh 를 새 그룹으로 띄워 부른 쪽에 알린다", async (t) => {
  const run = send(t, { files: { "check.sh": "x", "a b.txt": "x" }, guard: (argv) => ["guard", ...argv] })
  assert.deepEqual(run.tars, [{ args: ["-cf", "-", ...(process.platform === "darwin" ? ["--no-mac-metadata", "--no-xattrs"] : []), "-C", run.repo, "--null", "-T", "-"], input: "check.sh\0a b.txt" }])
  const [{ argv, options, ssh }] = run.started
  assert.deepEqual(argv.slice(0, 2), ["guard", "ssh"])
  assert.equal(argv.at(-2), "homeserver")
  // fd 3 파이프는 지킴이가 부른 쪽이 사라졌는지 보는 데 쓴다
  assert.deepEqual([options.detached, options.stdio], [true, ["pipe", "inherit", "pipe", "pipe"]])
  assert.deepEqual(run.spawned, [ssh])
  assert.equal(ssh.stdin.read()?.toString(), "packed")
  await ssh.finish("", 255)
  await run.done
})

test("원격 준비에 저장소 설정과 보내는 파일에서 읽은 값을 모두 넘긴다", async (t) => {
  const run = send(t, {
    files: { "package.json": "{}", "package-lock.json": "{}", "sub/gradlew": "x" },
    remote: { node: "24", jdk: "21", browsers: ["chromium"] },
    dir: "sub",
  })
  const script = run.started[0].argv.at(-1) ?? ""
  const hash = createHash("sha256").update("{}").digest("hex")
  for (const part of ["node --version", "java", "chromium", `orch-remote/deps/${hash}`, "GRADLE_USER_HOME", "sub", "./check.sh"]) assert.ok(script.includes(part), part)
  await run.started[0].ssh.finish("", 255)
  await run.done

  const deps = send(t, { files: { "web/package.json": "{}", "web/package-lock.json": "{}" }, remote: { deps: ["web"] } })
  assert.ok(deps.started[0].argv.at(-1)?.includes(`packages/npm-${hash}`))
  await deps.started[0].ssh.finish("", 255)
  await deps.done

  const root = send(t, { files: { "package.json": "{}", "package-lock.json": "{}" }, remote: { deps: ["."] } })
  assert.ok(root.started[0].argv.at(-1)?.includes(`packages/npm-${hash}`), "맨 위 폴더의 lock 도 보내는 파일에서 찾는다")
  await root.started[0].ssh.finish("", 255)
  await root.done
})

test("실행마다 다른 난수로 끝 표시를 만들어, 검사 출력이 끝난 것처럼 흉내 내지 못한다", async (t) => {
  const [a, b] = [send(t), send(t)].map((run) => run.started[0].ssh)
  assert.match(a.mark(""), /^orch-remote: [0-9a-f]{24} $/)
  assert.notEqual(a.mark(""), b.mark(""))
  for (const ssh of [a, b]) await ssh.finish("", 255)
})

test("ssh 가 0 으로 끝나도 끝 표시의 코드가 검사 결과이고, 줄바꿈 없이 끝난 표시도 읽는다", async (t) => {
  const got = await ended(t, (ssh) => `${ssh.mark("start")}\n검사 출력\n${ssh.mark("exit 3")}`, 0)
  assert.deepEqual(got, { result: { kind: "result", code: 3 }, shown: "검사 출력\n" })
})

test("끝 표시 없이 ssh 가 0 으로 끝나거나 신호로 죽으면 성공으로 보지 않는다", async (t) => {
  for (const [code, signal] of [
    [0, null],
    [null, "SIGKILL"],
    [null, null],
  ] as const) {
    const { result } = await ended(t, (ssh) => `${ssh.mark("start")}\n`, code, {}, signal)
    assert.deepEqual(result, { kind: "unavailable", reason: `검사가 도는 중 연결이 끊겼다(ssh 종료 코드 ${code ?? (signal ? 128 : 1)})` })
  }
})

test("다시 보낸 시도가 메모리 부족으로 거절되면 안내를 버리고, 처음 보냈거나 다른 까닭으로 안 됐으면 낸다", async (t) => {
  const refused = { kind: "unavailable", reason: "원격 메모리가 모자라 받지 않았다", refused: true }
  assert.deepEqual(await ended(t, () => "메모리가 모자라다\n", 75, { quiet: true }), { result: refused, shown: "" })
  assert.deepEqual(await ended(t, () => "메모리가 모자라다\n", 75), { result: refused, shown: "메모리가 모자라다\n" })
  const failed = await ended(t, () => "heavy-slot: 원격에 node 가 없다\n", 70, { quiet: true })
  assert.deepEqual([failed.result.kind, failed.shown], ["unavailable", "heavy-slot: 원격에 node 가 없다\n"])
})

test("보낼 파일을 읽거나 묶지 못하거나 설치할 수 없는 폴더가 있으면 ssh 를 띄우지 않고 이유를 낸다", async (t) => {
  for (const [host, reason] of [
    [{ git: 128 }, /보낼 파일을 읽지 못했다: git: broken/],
    [{ tar: 1 }, /tar 로 묶지 못했다: tar: broken/],
    [{ remote: { deps: ["web"] } }, /remote\.deps 폴더 web: lock 파일/],
  ] as const) {
    const run = send(t, host)
    const got = await run.done
    assert.ok(got.kind === "unavailable")
    assert.match(got.reason, reason)
    assert.deepEqual(run.started, [])
  }
})

test("ssh 를 띄우지 못하거나 표준 입력을 다 받기 전에 끝나도 던지지 않고 원격이 안 된 것으로 본다", async (t) => {
  const missing = send(t)
  missing.started[0].ssh.emit("error", new Error("spawn perl ENOENT"))
  assert.deepEqual(await missing.done, { kind: "unavailable", reason: "ssh 를 돌리지 못했다: spawn perl ENOENT" })
  const closed = send(t)
  closed.started[0].ssh.stdin.emit("error", new Error("write EPIPE"))
  await closed.started[0].ssh.finish("", 255)
  assert.deepEqual(await closed.done, { kind: "unavailable", reason: "접속하지 못했다(ssh 종료 코드 255)" })
})

test("ssh 설정에서 별칭이 가리키는 호스트를 읽고, 읽지 못하면 null 이라 부른 쪽이 별칭으로 자리를 센다", (t) => {
  const read = (status: number | null, stdout: string) => {
    const mock = t.mock.method(childProcess, "spawnSync", (command: string, args: string[]) => {
      assert.deepEqual([command, ...args], ["ssh", "-G", "homeserver"])
      return { status, stdout }
    })
    syncBuiltinESMExports()
    try {
      return sshHostname("homeserver")
    } finally {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
  }
  assert.equal(read(0, "user me\nhostname box.example\nport 22\n"), "box.example")
  assert.equal(read(255, "hostname box.example\n"), null)
  assert.equal(read(0, "user me\n"), null)
})
