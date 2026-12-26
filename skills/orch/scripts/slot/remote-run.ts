// 무거운 검사 하나를 저장소의 원격 호스트에서 돌린다. heavy-slot.ts 가 원격 대상이라 판단한 명령만 부른다.
// 스펙 docs/features/orch/machine-load/spec.md REQ11, REQ13, REQ16, REQ17. 설계 design.md "원격 실행(PR4)", DECISION11.
// 묶어 보내는 방식은 skills/machine-cleanup/scripts/remote.ts 를 따른다.
//
// 보내는 것: 워크트리에서 git 이 추적하는 파일과 추적하지 않지만 무시 대상이 아닌 파일(`git ls-files -co --exclude-standard`).
//     지워진 추적 파일은 뺀다. 커밋하지 않은 변경도 그대로 간다(스펙 DECISION16).
//     하위 모듈과 중첩 저장소는 그 안에서 같은 목록을 따로 읽어 파일만 보낸다(packList). 폴더째 묶으면 그 안의 무시 대상(.env 등)과 .git 까지 가고,
//     .git 때문에 원격의 `git add` 가 실패한다. tar 로 묶어 `ssh -o BatchMode=yes -T <별칭>` 의 표준 입력으로 보낸다.
// 보내는 명령줄(remoteArgv): 맥에서만 맞는 경로를 원격에서 맞게 바꾼다. 바꿀 수 없으면 heavy-slot 이 원격으로 보내지 않고 맥에서 돌린다.
//     첫 조각이 이 프로세스의 node(process.execPath)나 이름이 node 인 절대경로면 원격 PATH 의 `node` 로 바꾼다.
//     워크트리 안 절대경로(`--x=/경로`, `env X=/경로` 의 값 포함)는 작업 폴더 기준 상대 경로(`./` 나 `../` 로 시작)로 바꾼다.
//     워크트리 밖 절대경로나 `..` 로 워크트리 밖을 가리키는 상대 경로가 하나라도 있으면 바꿀 수 없다.
//     상대 경로가 지나는 링크가 워크트리 밖을 가리켜도 같다(leavesByLink). 링크만 보내고 가리키는 폴더는 보내지 않는다.
//     없는 파일, `--x=` 와 `X=` 뒤의 값, 셸의 `-c` 글, PATH 에서 찾는 첫 조각에는 이 확인을 하지 않는다.
//     작업 이름이 그런 링크의 이름과 같으면(`gradle build`) 파일과 구분할 수 없어 맥에서 돈다.
//     node_modules 는 원격이 따로 준비하므로(원격 셸 5) 밖을 가리켜도 보낸다.
//     글 가운데에 워크트리나 홈 폴더의 경로가 든 조각(`bash -c "cd /경로 && ..."`, `file:///경로`)도 바꿀 수 없다. 그대로 보내면 원격에 그 경로가 없어
//     검사가 실패로 끝나고, 그 실패를 검사 결과로 알린다.
//     인자 가운데에 붙은 경로(`-I/경로`, `a.jar:/경로`)도 셸 글과 같은 기준(strayAbsolute, upPaths)으로 본다. `:` 로 이은 값은 조각마다 본다(argReason).
//     운영체제 폴더(SYSTEM_PATH)의 경로인 인자는 그대로 보낸다. 첫 조각이면 바꿀 수 없다.
//     `--grep=/foo/` 처럼 `/` 로 시작하는 정규식은 폴더 경로와 구분할 수 없어 맥에서 돈다.
//     셸의 `-c` 글과 그 뒤 인자는 글 안에서 cd 하거나 변수로 받을 수 있어 경로를 고치지 않는다. 원격에서 뜻이 달라질 것이 있으면 바꿀 수 없다고 본다(shellReason).
//     워크트리와 홈 폴더의 경로, `~`, `$HOME`, `file://`, 운영체제 폴더(SYSTEM_PATH) 밖의 절대경로, 워크트리 밖을 가리키는 `..` 이 그것이다.
//     node 로 보는 첫 조각은 이름이 정확히 node 인 것뿐이다. node24 같은 이름은 워크트리 밖 경로라 맥에서 돈다.
//     작업 폴더가 워크트리의 하위 폴더면 원격에서도 같은 하위 폴더로 들어가 돈다. 작업 폴더가 워크트리 밖이면 바꿀 수 없다.
// 원격 셸(remoteScript):
//     1. `${TMPDIR:-/tmp}` 아래 하루 지난 `orch-remote-*` 폴더를 지운다(연결이 끊겨 trap 이 돌지 못한 것의 회수)
//     2. `mktemp -d` 로 `orch-remote-XXXXXX` 를 둘 만든다. 하나는 워크트리를 풀 폴더, 하나는 검사의 TMPDIR 이다.
//        trap 으로 끝나면(실패, 중단 포함) 둘 다 지운다. 검사가 임시 폴더에 남긴 결과(run-tests.ts 의 결과 폴더 등)도 원격에 남지 않는다.
//        TMPDIR 를 워크트리 안에 두지 않는 것은 검사가 `git ls-files --others` 로 임시 파일을 저장소 파일로 읽지 않게 하려는 것이다
//     3. 푼 폴더에서 `git init` 과 `git add -A` 로 새 저장소를 만든다. 추적 목록이 보낸 파일(맥의 `git ls-files -co --exclude-standard`)과 같아져
//        `git ls-files` 와 `.git` 을 보는 검사가 맥과 같게 돈다. 원격 사용자의 전역 ignore 는 보지 않는다. 커밋은 만들지 않는다.
//        한계: 맥에서 무시 대상인데 `git add -f` 로 추적한 파일은 보내지만 원격에서는 추적하지 않는다. 맥에서 물려받은 GIT_DIR 류 환경 변수는 지운다.
//        원격에 git 이 없으면 준비 실패다
//     4. 설정의 remote.node 가 있으면 원격 `node --version` 을 앞자리부터 맞춰 본다
//     5. 보낼 파일에 워크트리 루트의 package-lock.json 이 있으면(lockHash) `~/.cache/orch-remote/deps/<lockfile sha256>` 에 `npm ci --ignore-scripts` 로 한 번 설치해 두고
//        node_modules 를 링크로 건다. 원격에 남는 것은 이 의존성 캐시와 아래 Gradle 캐시뿐이다(스펙 REQ11)
//        설정의 remote.deps 가 있으면 루트 대신 그 목록의 폴더를 설치한다(depsPlan, depsLines). 이때는 node_modules 를 캐시하지 않는다.
//        workspace 의 상대 링크(node_modules/<패키지> -> ../packages/<패키지>)가 캐시를 만든 다른 실행의 폴더를 가리켜 옛 코드를 검사하기 때문이다.
//        대신 패키지 관리자의 내려받기 캐시를 `~/.cache/orch-remote/packages/<pnpm|npm>-<lock 파일 sha256>` 에 두고 실행마다 푼 폴더에 설치한다.
//        그래서 lock 이 같고 workspace 의 다른 파일이 달라도 섞이지 않는다. 동시 설치와 중단된 설치는 두 도구의 캐시가 견딘다.
//        사용 표시와 14일 기준은 5-2 의 Gradle 캐시와 같고, remote.deps 를 쓰는 검사가 돌 때 지운다. pnpm 은 원격에 있어야 하고 packageManager 와 버전이 같아야 한다.
//        pnpm 과 corepack 이 다른 버전을 스스로 내려받는 기능은 꺼서 원격에 프로그램을 설치하지 않는다
//     아래 5-1~5-3 은 docs/features/orch/instance-distribution/spec.md REQ9, 설계 design.md "무거운 검사 원격 실행 넓히기(PR1)" 와 DECISION1~3 이다.
//     5-1. 설정의 remote.jdk 가 있으면 `${JAVA_HOME:+$JAVA_HOME/bin/}java -version` 의 주 버전(1.8 은 8)이 같아야 한다
//     5-2. 워크트리 루트나 하위 폴더에 gradlew 가 있으면 Gradle 저장소다(gradleDirs). 맥이 빌드 설정 파일(gradleHash)의 sha256 을 만들어 보내고,
//          원격은 `~/.cache/orch-remote/gradle/<해시>` 를 GRADLE_USER_HOME 으로 쓴다. 래퍼 배포판과 의존성이 여기 남는다.
//          폴더의 사용 표시 파일(.orch-last-used)을 쓸 때마다 고친다. 표시가 14일 지난 해시 폴더는 준비 단계 맨 앞(2 다음)에서 지운다.
//          원격 계정의 ~/.gradle/gradle.properties(사설 저장소 자격 증명)가 있으면 해시 폴더에 링크로 건다. 맥에서는 보내지 않는다.
//          데몬을 끄고(GRADLE_OPTS 의 -Dorg.gradle.daemon=false) JVM 임시 폴더를 검사 TMPDIR 로 돌린다(JAVA_TOOL_OPTIONS 의 -Djava.io.tmpdir).
//          동시 실행은 Gradle 의 캐시 잠금에 맡긴다
//     5-3. 설정의 remote.browsers 가 있으면 링크한 의존성의 playwright-core/browsers.json 이 정한 리비전 폴더
//          (`<이름의 - 를 _ 로>-<리비전>`, revisionOverrides 의 리비전도 후보)가 브라우저 캐시(PLAYWRIGHT_BROWSERS_PATH,
//          없으면 ${XDG_CACHE_HOME:-~/.cache}/ms-playwright, macOS 는 ~/Library/Caches/ms-playwright)에 있어야 한다.
//          내려받지 않는다. playwright-core 가 없어도 준비 실패다. remote.deps 가 있으면 그 폴더마다 찾는다(browserLines)
//     6. 작업 폴더가 하위 폴더면 그리로 들어간다
//     7. 명령을 돌리기 직전과 끝난 뒤 표준 오류에 끝 표시 `orch-remote: <난수> start`, `orch-remote: <난수> exit <코드>` 를 낸다.
//        시작 표시를 내는 본문의 글 `orch-remote: %s start` 는 원격 입구와의 약속이다. 원격 인스턴스의 SSH 입구는 받은 명령에 이 글이 있으면
//        무거운 검사로 보고, 메모리 여유가 모자라면 시작하지 않고 종료 코드 75 로 거절한다. 글을 바꾸면 입구의 거절이 오류 없이 꺼진다.
//        바꾸려면 입구가 찾는 글을 먼저 함께 바꾼다.
//        난수는 실행마다 만들어 검사 출력이 표시를 흉내 내지 못한다. 명령에는 HEAVY_SLOT_HELD=remote 를 물려 원격 안의 대기열 호출을 건너뛴다
//        검사가 끝나면 검사 프로세스 그룹에 TERM 을 보낸다. 검사가 띄우고 간 프로세스(Kotlin 컴파일 데몬 등)가 메모리를 쥐고 남지 않게 한다.
//        스스로 새 세션으로 옮긴 프로세스에는 닿지 않는다
//     1~6 의 실패는 종료 코드 70 이다. 이유는 표준 오류에 `heavy-slot: ` 으로 시작하는 줄로 낸다.
// 결과(설계 DECISION11): 끝 표시가 있으면 그 코드가 검사 결과다(kind result). 맥에서 다시 돌리지 않는다(스펙 DECISION11).
//     끝 표시가 없으면 원격이 안 된 것이다(kind unavailable). 이유는 접속 실패(ssh 255), 원격 준비 실패(70), 메모리가 모자란 원격 입구의 거절(75),
//     도는 중 연결 끊김(시작 표시만 있음) 순이다. 255, 70, 75 는 시작 표시도 없을 때만 그렇게 읽는다.
//     75 로 읽은 거절에는 refused 가 붙는다. heavy-slot 이 이것만 간격을 두고 다시 보낸다. 거절도 워크트리를 묶어 보내기 시작한 뒤에 온다.
//     끝 표시 줄은 화면에 내지 않고, 나머지 표준 오류와 표준 출력은 그대로 흘려보낸다. 다시 보낸 시도(quiet)는 시작 표시 전의 표준 오류를
//     모아 두었다가 거절이면 버린다. 거절될 때마다 같은 안내가 되풀이되지 않게 한다
// 기록(스펙 REQ17): 시도마다 <orch 루트>/store/records/remote-runs.jsonl 에 한 줄을 더한다. orch 루트는 ORCH_DIR 를 보지 않는 기본 자리다.
//     형식은 slot/remote-runs.schema.ts 가 정의한다.
//
// 호스트는 부르는 쪽이 저장소 설정에서 읽어 넘긴 별칭 하나뿐이다. 이 파일은 옵션이나 환경 변수로 호스트를 받지 않는다(스펙 REQ16).

import { spawn, spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { loadConfig } from "../lib/config.ts"
import { compileHeavy } from "../core/heavy.ts"
import { shellCall } from "../core/shell-args.ts"
import { remoteSettings } from "../core/remote.ts"
import type { Remote } from "../core/remote.ts"
import { mainCheckout } from "../lib/git.ts"
import { pathOf } from "../lib/paths.ts"
import { stateFile } from "../lib/state-layout.ts"
import type { RemoteRecord } from "./remote-runs.schema.ts"

export const SSH_FAILED = 255
export const SETUP_FAILED = 70
// 원격 입구가 메모리 여유가 모자라 검사를 시작하지 않고 거절한 코드(머리 주석의 원격 셸 7)
export const MEMORY_REFUSED = 75
const STALE_MINUTES = 24 * 60
// Gradle 해시 캐시를 지우는 기준(설계 DECISION1). find -mtime 의 일 수다
export const GRADLE_STALE_DAYS = 14
// 연결이 조용히 끊겨도(호스트 전원, 네트워크 변경) 1분 안에 255 로 끝나 맥으로 되돌아오게 한다(스펙 REQ13)
export const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-T"]

// refused 는 원격 입구가 메모리 부족으로 시작 전에 거절한 것이다. 앞 검사가 끝나면 풀리므로 다시 보낼 수 있다
export type RunResult = { kind: "result"; code: number } | { kind: "unavailable"; reason: string; refused?: true }

// 셸 작은따옴표 인용
export const shq = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

// 저장소 설정의 remote 절. ORCH_DIR 를 보지 않는 기본 orch 루트의 config.json 에서 읽는다(스펙 REQ16).
// 없으면 null, 틀리면 ConfigError 다
// localOnly 는 같은 파일의 heavy.local_only 다. 보내기 직전 확인도 같은 파일에서 함께 다시 읽는다
export function loadRemote(repo: string): { remote: Remote | null; localOnly: RegExp[] } {
  const config = loadConfig(repo, { file: pathOf("config", repo, "") })
  const remote = remoteSettings(config.remote)
  const localOnly = compileHeavy(config.heavy).local_only
  return { remote, localOnly }
}

// 원격 셸 본문. lockHash 는 package-lock.json 의 sha256(없으면 null)이다
// gradleHash 는 Gradle 빌드 설정의 sha256(Gradle 저장소가 아니면 null)이다
// dir 는 워크트리 기준 하위 폴더(없으면 빈 문자열)다
// deps 는 설정의 remote.deps 를 depsPlan 으로 푼 것이다. 비지 않으면 lockHash 를 보지 않는다
export type ScriptOptions = { node?: string; jdk?: string; browsers?: string[]; lockHash: string | null; gradleHash?: string | null; dir?: string; deps?: Deps[] }

// 원격에서 의존성을 설치할 폴더 하나. version 은 package.json 의 packageManager 가 정한 버전이고, 설치할 수 없으면 error 가 이유다
export type Deps = { dir: string; manager: "npm" | "pnpm"; hash: string; version?: string } | { dir: string; error: string }

export function remoteScript(argv: string[], nonce: string, opts: ScriptOptions): string {
  const lines = [
    `n=${shq(nonce)}`,
    'base="${TMPDIR:-/tmp}"',
    `find "$base" -maxdepth 1 -type d -name 'orch-remote-*' -mmin +${STALE_MINUTES} -exec rm -rf {} + 2>/dev/null`,
    `d=$(mktemp -d "$base/orch-remote-XXXXXX") || exit ${SETUP_FAILED}`,
    "rt=",
    `trap 'rm -rf "$d" \${rt:+"$rt"}' EXIT`,
    `trap 'exit 129' HUP`,
    `trap 'exit 130' INT`,
    `trap 'exit 143' TERM`,
    `rt=$(mktemp -d "$base/orch-remote-XXXXXX") || exit ${SETUP_FAILED}`,
    `tar -xf - -C "$d" || exit ${SETUP_FAILED}`,
    `cd "$d" || exit ${SETUP_FAILED}`,
    "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX",
    `command -v git >/dev/null 2>&1 || { echo "heavy-slot: 원격에 git 이 없다" >&2; exit ${SETUP_FAILED}; }`,
    `{ git -c init.defaultBranch=main init -q && git -c core.excludesFile=/dev/null add -A; } || { echo "heavy-slot: 원격 임시 폴더에 git 저장소를 만들지 못했다" >&2; exit ${SETUP_FAILED}; }`,
  ]
  const deps = opts.deps ?? []
  lines.push(gradleSweepLine())
  if (deps.length > 0) lines.push(sweepLine("packages"))
  if (opts.node) {
    const want = shq(opts.node)
    lines.push(
      `v=$(node --version 2>/dev/null) || { echo "heavy-slot: 원격에 node 가 없다" >&2; exit ${SETUP_FAILED}; }`,
      `case "$v" in v${want}|v${want}.*) ;; *) echo "heavy-slot: 원격 node $v 가 설정의 ${opts.node} 와 다르다" >&2; exit ${SETUP_FAILED};; esac`,
    )
  }
  if (deps.length > 0) lines.push(...depsLines(deps))
  else if (opts.lockHash) {
    lines.push(
      `c="$HOME/.cache/orch-remote/deps/${opts.lockHash}"`,
      'if [ ! -d "$c/node_modules" ]; then',
      '  t="$c.tmp.$$"',
      '  rm -rf "$t"',
      `  mkdir -p "$t" && cp package.json package-lock.json "$t"/ && (cd "$t" && npm ci --ignore-scripts --no-audit --no-fund >&2) && mkdir -p "$t/node_modules" || { rm -rf "$t"; echo "heavy-slot: 원격 의존성 설치가 실패했다" >&2; exit ${SETUP_FAILED}; }`,
      // rename 은 원자적이고 비지 않은 폴더를 덮지 않아, 동시에 처음 설치한 둘 가운데 하나만 캐시를 채운다. 진 쪽은 자기 설치를 버린다.
      // node_modules 없이 남은 캐시 폴더(채우기 직전에 끊김)도 다시 채운다. mv 는 이미 있는 폴더의 안으로 옮겨 쓰지 않는다
      '  mkdir -p "$c" && node -e "fs.renameSync(process.argv[1], process.argv[2])" "$t/node_modules" "$c/node_modules" 2>/dev/null',
      '  rm -rf "$t"',
      "fi",
      `[ -d "$c/node_modules" ] || ${fail("원격 의존성 캐시를 채우지 못했다")}`,
      `ln -s "$c/node_modules" node_modules || exit ${SETUP_FAILED}`,
    )
  }
  lines.push(...jdkLines(opts.jdk), ...gradleLines(opts.gradleHash ?? null), ...browserLines(opts.browsers ?? [], deps))
  // 검사는 따로 프로세스 그룹(set -m)으로 띄우고 wait 로 기다린다. 그래야 신호 처리가 바로 돌아 검사 그룹을 끈다.
  // dash 는 터미널이 없으면 set -m 을 켜지 못한다. 그때는 setsid 로 그룹을 나눈다. set -m 이 되면 setsid 가 한 번 더 fork 해 p 가 달라지므로 쓰지 않는다.
  // ssh -T 는 연결이 끊겨도 HUP 을 보내지 않으므로, 감시 루프가 처음 부모(sshd 쪽)가 사라지면 검사 그룹을 끈다
  if (opts.dir) lines.push(`cd ${shq(opts.dir)} || exit ${SETUP_FAILED}`)
  const stop = (code: number) => `'kill -TERM -"$p" 2>/dev/null; exit ${code}'`
  lines.push(
    "export HEAVY_SLOT_HELD=remote",
    "TMPDIR=$rt",
    "export TMPDIR",
    "pp=$PPID",
    `printf 'orch-remote: %s start\\n' "$n" >&2`,
    "set -m 2>/dev/null",
    "case $- in *m*) s=;; *) s=$(command -v setsid);; esac",
    `$s ${argv.map(shq).join(" ")} </dev/null &`,
    "p=$!",
    "set +m 2>/dev/null",
    `trap ${stop(129)} HUP`,
    `trap ${stop(130)} INT`,
    `trap ${stop(143)} TERM`,
    "trap '' PIPE",
    '( while kill -0 "$pp" 2>/dev/null && kill -0 "$p" 2>/dev/null; do sleep 2; done; kill -TERM -"$p" 2>/dev/null ) </dev/null >/dev/null 2>&1 &',
    "w=$!",
    'wait "$p"',
    "code=$?",
    'kill "$w" 2>/dev/null',
    'kill -TERM -"$p" 2>/dev/null',
    `printf 'orch-remote: %s exit %s\\n' "$n" "$code" >&2`,
    'exit "$code"',
  )
  return lines.join("\n")
}

const fail = (message: string) => `{ echo ${shq(`heavy-slot: ${message}`)} >&2; exit ${SETUP_FAILED}; }`

// 5-1. 원격 java 의 주 버전. `openjdk version "21.0.2"` 는 21, `java version "1.8.0_392"` 는 8 이다
function jdkLines(jdk: string | undefined): string[] {
  if (!jdk) return []
  return [
    `jv=$("\${JAVA_HOME:+$JAVA_HOME/bin/}java" -version 2>&1) || ${fail(`원격에 java 가 없다(JAVA_HOME 이나 PATH). 설정의 remote.jdk 는 ${jdk} 다`)}`,
    String.raw`jv=$(printf '%s\n' "$jv" | sed -n 's/.* version "\([^"]*\)".*/\1/p' | head -n 1)`,
    'case "$jv" in 1.*) jm=${jv#1.}; jm=${jm%%[!0-9]*};; *) jm=${jv%%[!0-9]*};; esac',
    `[ "$jm" = ${shq(jdk)} ] || { echo "heavy-slot: 원격 JDK \${jv:-버전을 읽지 못함} 가 설정의 remote.jdk ${jdk} 와 다르다" >&2; exit ${SETUP_FAILED}; }`,
  ]
}

// 준비 단계 맨 앞에서 사용 표시가 14일 지난 Gradle 해시 폴더를 지운다(설계 DECISION1). Gradle 저장소가 아닌 검사도 지운다.
// find -mtime +N 은 지난 일수를 내림해 N 보다 커야 맞으므로 14일 지난 것을 고르려고 13 을 쓴다.
// 지우기 직전에 표시의 나이를 다시 봐, 그 사이 다른 검사가 같은 폴더를 쓰기 시작했으면 지우지 않는다
export const gradleSweepLine = (): string => sweepLine("gradle")

// `~/.cache/orch-remote/<kind>/<해시>` 폴더를 사용 표시로 정리한다. Gradle 캐시와 remote.deps 의 내려받기 캐시가 같이 쓴다
function sweepLine(kind: "gradle" | "packages"): string {
  const days = GRADLE_STALE_DAYS - 1
  const recheck = `[ -n "$(find "$1" -mtime +${days} 2>/dev/null)" ] && rm -rf "\${1%/*}"`
  return `find "$HOME/.cache/orch-remote/${kind}" -mindepth 2 -maxdepth 2 -name .orch-last-used -mtime +${days} -exec sh -c ${shq(recheck)} _ {} \\; 2>/dev/null`
}

// 5. remote.deps 의 폴더마다 설치한다. 설치할 수 없는 폴더가 하나라도 있으면 아무것도 설치하지 않고 끝낸다.
// pnpm 의 버전 바꾸기는 10 까지 manage_package_manager_versions, 11 부터 pm_on_fail 로 끈다
function depsLines(deps: Deps[]): string[] {
  const bad = deps.find((one) => "error" in one)
  if (bad && "error" in bad) return [fail(`원격 의존성을 준비하지 못한다. 설정의 remote.deps 폴더 ${bad.dir}: ${bad.error}`)]
  const lines = ['pm() { COREPACK_ENABLE_NETWORK=0 npm_config_manage_package_manager_versions=false pnpm_config_pm_on_fail=ignore pnpm "$@" </dev/null; }']
  for (const one of deps) {
    if ("error" in one) continue
    const { dir, manager, hash, version } = one
    const at = shq(dir)
    lines.push(`command -v ${manager} >/dev/null 2>&1 || ${fail(`원격에 ${manager} 이 없다(remote.deps 의 ${dir} 에 필요하다)`)}`)
    if (manager === "pnpm") {
      lines.push(
        `pv=$(cd ${at} && pm --version 2>/dev/null) || ${fail(`원격 pnpm 의 버전을 ${dir} 폴더에서 읽지 못했다`)}`,
        ...(version
          ? [`[ "$pv" = ${shq(version)} ] || { echo "heavy-slot: 원격 pnpm $pv 가 "${shq(`${dir}/package.json 의 packageManager pnpm@${version}`)}" 과 다르다" >&2; exit ${SETUP_FAILED}; }`]
          : []),
      )
    }
    lines.push(
      `pc="$HOME/.cache/orch-remote/packages/${manager}-${hash}"`,
      `{ mkdir -p "$pc" && touch "$pc/.orch-last-used"; } || ${fail("원격 의존성 캐시 폴더를 만들지 못했다")}`,
      `(cd ${at} && ${
        manager === "pnpm"
          ? 'pm install --frozen-lockfile --ignore-scripts --prefer-offline --store-dir "$pc/store"'
          : 'npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --cache "$pc/cache" </dev/null'
      } >&2) || ${fail(`원격 의존성 설치가 실패했다(${dir}, ${manager})`)}`,
    )
  }
  return lines
}

// 5-2. Gradle 해시 캐시와 데몬 끄기, JVM 임시 폴더
function gradleLines(hash: string | null): string[] {
  if (!hash) return []
  return [
    'gu="$HOME/.cache/orch-remote/gradle"',
    `g="$gu/${hash}"`,
    `{ mkdir -p "$g" && touch "$g/.orch-last-used"; } || ${fail("원격 Gradle 캐시 폴더를 만들지 못했다")}`,
    '[ -f "$HOME/.gradle/gradle.properties" ] && [ ! -e "$g/gradle.properties" ] && ln -s "$HOME/.gradle/gradle.properties" "$g/gradle.properties" 2>/dev/null',
    "GRADLE_USER_HOME=$g",
    'GRADLE_OPTS="${GRADLE_OPTS:+$GRADLE_OPTS }-Dorg.gradle.daemon=false"',
    'JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:+$JAVA_TOOL_OPTIONS }-Djava.io.tmpdir=$rt"',
    "export GRADLE_USER_HOME GRADLE_OPTS JAVA_TOOL_OPTIONS",
  ]
}

// 5-3. Playwright 브라우저 리비전 폴더. browsers.json 은 node 로 읽는다(node 가 없으면 준비 실패)
// 리비전 후보는 revision 과 플랫폼별 revisionOverrides 의 값이다. 원격 플랫폼 이름을 셸에서 Playwright 와 똑같이 셈하지 않으므로
// 후보 폴더 가운데 하나라도 있으면 준비된 것으로 본다. 맞지 않는 리비전이면 검사 실패로 보고된다
// browsers.json 은 표준 입력으로 받는다. 모듈을 불러오지 않아 저장소의 런타임 정책 검사(import 목록)에 걸리지 않는다
const BROWSER_DIR_JS = [
  "let text = ''",
  "process.stdin.setEncoding('utf8')",
  "process.stdin.on('data', (chunk) => { text += chunk })",
  "process.stdin.on('end', () => {",
  "  const name = process.argv[1]",
  "  const found = (JSON.parse(text).browsers || []).find((b) => b.name === name)",
  "  if (!found || !found.revision) process.exit(3)",
  "  const revs = [found.revision, ...Object.values(found.revisionOverrides || {})]",
  "  process.stdout.write([...new Set(revs)].map((r) => found.name.replace(/-/g, '_') + '-' + r).join('\\n'))",
  "})",
].join("\n")

// deps 가 있으면 그 폴더마다 playwright-core 를 찾아 모두 확인한다. pnpm 은 직접 의존성만 node_modules 바로 아래에 두므로
// playwright, @playwright/test 의 링크를 따라가 옆에 있는 것을 보고, 하위 패키지만 쓰면 .pnpm 의 것을 모두 본다. 경로의 `..` 은 링크를 푼 자리 기준이다
function browserLines(browsers: string[], deps: Deps[]): string[] {
  if (browsers.length === 0) return []
  const node = `command -v node >/dev/null 2>&1 || ${fail("원격에 node 가 없어 브라우저 리비전을 읽지 못한다")}`
  if (deps.length === 0) {
    return [
      "pj=node_modules/playwright-core/browsers.json",
      `[ -f "$pj" ] || ${fail("원격 의존성에 playwright-core 가 없어 브라우저 리비전을 알 수 없다(package-lock.json 에 playwright 가 있어야 한다)")}`,
      ...browserCacheLines("node_modules/playwright-core"),
      node,
      ...revisionLines(browsers, "playwright-core", ""),
    ]
  }
  const dirs = deps.map((one) => one.dir)
  return [
    "cores=",
    `for q in ${dirs.map(shq).join(" ")}; do`,
    "  hit=",
    '  for x in "$q/node_modules/playwright-core" "$q/node_modules/playwright/../playwright-core" "$q/node_modules/@playwright/test/../../playwright/../playwright-core"; do',
    '    [ -z "$hit" ] && [ -f "$x/browsers.json" ] && hit=$x',
    "  done",
    '  [ -n "$hit" ] || for x in "$q"/node_modules/.pnpm/playwright-core@*/node_modules/playwright-core; do [ -f "$x/browsers.json" ] && hit="$hit $x"; done',
    '  cores="$cores $hit"',
    "done",
    `[ -n "$(echo $cores)" ] || ${fail(`원격 의존성에 playwright-core 가 없어 브라우저 리비전을 알 수 없다(remote.deps 의 ${dirs.join(", ")} 에서 찾았다. 이 가운데 한 폴더의 lock 파일에 playwright 가 있어야 한다)`)}`,
    node,
    "for core in $cores; do",
    "pj=$core/browsers.json",
    ...browserCacheLines("$core"),
    ...revisionLines(browsers, "$core", ". 리비전은 $core 에서 읽었다"),
    "done",
  ]
}

// 브라우저 캐시 폴더(pb)를 정한다. core 는 셸에서 읽는 playwright-core 폴더다
const browserCacheLines = (core: string): string[] => [
  'case "${PLAYWRIGHT_BROWSERS_PATH:-}" in',
  `  0) pb=${core}/.local-browsers;;`,
  '  "") if [ "$(uname -s)" = Darwin ]; then pb="$HOME/Library/Caches/ms-playwright"; else pb="${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright"; fi;;',
  "  *) pb=$PLAYWRIGHT_BROWSERS_PATH;;",
  "esac",
]

// $pj 가 정한 리비전 폴더가 $pb 에 있는지 본다. where 는 실패 문구에 붙일 출처다
const revisionLines = (browsers: string[], core: string, where: string): string[] => [
  `for b in ${browsers.map(shq).join(" ")}; do`,
  `  bd=$(node -e ${shq(BROWSER_DIR_JS)} "$b" <"$pj") || { echo "heavy-slot: ${core} 의 browsers.json 에서 브라우저 $b 의 리비전을 읽지 못했다" >&2; exit ${SETUP_FAILED}; }`,
  "  ok=",
  '  for x in $bd; do [ -d "$pb/$x" ] && ok=1; done',
  `  [ -n "$ok" ] || { echo "heavy-slot: 원격 브라우저 캐시 $pb 에 "$bd" 가 없다${where}(npx playwright install $b 로 준비한다)" >&2; exit ${SETUP_FAILED}; }`,
  "done",
]

// gradlew 가 있는 폴더(워크트리 기준이고 `/` 로 끝난다. 루트는 빈 문자열). 루트에 있으면 루트만 낸다.
// 하위 폴더까지 함께 보면 루트에 gradlew 가 있는 저장소의 해시가 바뀌어 캐시를 다시 받는다
export function gradleDirs(files: string[]): string[] {
  if (files.includes("gradlew")) return [""]
  return files.filter((name) => name.endsWith("/gradlew")).map((name) => name.slice(0, -"gradlew".length))
}

// Gradle 저장소(gradleDirs 가 비지 않음)면 빌드 설정 파일의 경로와 내용으로 만든 sha256, 아니면 null.
// files 는 보낼 파일 목록(packList)이다. 빌드 설정 파일은 모든 *.gradle, *.gradle.kts, gradle.properties 와
// gradlew 옆의 gradle/libs.versions.toml, gradle/wrapper/gradle-wrapper.properties 다
export function gradleHash(worktree: string, files: string[]): string | null {
  const dirs = gradleDirs(files)
  if (dirs.length === 0) return null
  const beside = new Set(dirs.flatMap((dir) => [`${dir}gradle/libs.versions.toml`, `${dir}gradle/wrapper/gradle-wrapper.properties`]))
  const picked = files
    .filter((name) => {
      const base = basename(name)
      return base.endsWith(".gradle") || base.endsWith(".gradle.kts") || base === "gradle.properties" || beside.has(name)
    })
    .sort()
  const hash = createHash("sha256")
  for (const name of picked) {
    hash.update(`${name}\0`)
    try {
      hash.update(readFileSync(join(worktree, name)))
    } catch {
      // 링크가 깨졌거나 폴더면 경로만 넣는다
    }
    hash.update("\0")
  }
  return hash.digest("hex")
}

// 원격에도 같은 뜻으로 있는 운영체제 폴더
const SYSTEM_PATH = /^\/(dev|bin|sbin|usr\/bin|usr\/sbin)\//
// 셸 글에서 경로가 시작하는 자리. 글의 처음, 공백, 따옴표, 연산자, `=`, `:`, `-I/경로` 꼴의 한 글자 옵션 뒤다
const PATH_START = String.raw`(?<=^|[\s"'\x60=:;&|()<>,{}[\]@]|(?:^|\s)-[A-Za-z])`
const TILDE = new RegExp(String.raw`${PATH_START}~`)
const ABSOLUTE = new RegExp(String.raw`${PATH_START}\/[^\s"'\x60;:&|()<>,/][^\s"'\x60;:&|()<>,]*`, "g")

// 글에서 원격에 없는 절대경로. 셸 글과 인자가 함께 쓴다
const strayAbsolute = (text: string): string | undefined => (text.includes("file:///") ? "file:///" : (text.match(ABSOLUTE) ?? []).find((path) => !SYSTEM_PATH.test(path)))

// 글에서 `..` 조각이 든 상대 경로. `-I../x` 는 `../x` 로 낸다. 셸 글과 인자가 함께 쓴다
const upPaths = (text: string): string[] =>
  text
    .split(/[\s"'\x60=:&|()<>,{}[\]]+/)
    .map((word) => word.replace(/^-[A-Za-z](?=\.\.)/, ""))
    .filter((path) => path.split("/").includes(".."))

// 인자에서 경로를 나누지 않는 글. 주소, 정규식의 `[...]` 와 `(?:`, 셸이 이미 읽어 보통 글자가 된 공백, 따옴표, 괄호, `&`, `|`, `<`, `>` 다.
// 가리지 않으면 `src/{a,b}/t.ts`, `app/(group)/t.ts`, 테스트 이름 `GET /api` 를 셸 글처럼 나눠 맥 경로로 잘못 읽는다
const ARG_PLAIN = /(?<![\w+.-])[A-Za-z][\w+.-]*:\/\/[^\s/][^\s,]*|\[[^\]]*\]|\(\?(?:<?[=!]|:)|[\s"'\x60&|()<>{}[\]]/g

// 운영체제 폴더의 경로 하나뿐인 인자. 뒤에 다른 글이 붙은 값(`/bin/sh /경로`)은 아니다
const systemArg = (value: string): boolean => SYSTEM_PATH.test(value) && /^[\w.+/-]+$/.test(value)

// 셸 글이 아닌 인자 하나를 원격으로 보내면 안 되는 까닭. 없으면 null 이다.
// options 면 옵션을 모은 값(`NODE_OPTIONS=--a --import /경로`)이라 공백에서도 나눈다
function argReason(value: string, options: boolean, inside: (path: string) => boolean): string | null {
  const text = value.replace(ARG_PLAIN, (mark) => (options && mark.trim() === "" ? mark : "_"))
  const absolute = strayAbsolute(text)
  if (absolute) return `맥 경로 ${absolute} 가 있다`
  const up = upPaths(text).find((path) => !inside(path))
  return up === undefined ? null : `워크트리 밖을 가리키는 ${up} 가 있다`
}

// 셸 글을 원격으로 보내면 안 되는 까닭. 없으면 null 이다. here 는 글을 시작하는 폴더이고 inside 는 워크트리 안인지다.
// 셸을 다 해석하지 않는다. 어느 폴더에서 도는지 확실하지 않은 `..` 은 밖을 가리킨다고 본다
function shellReason(text: string, here: string, local: string[], inside: (target: string) => boolean): string | null {
  const found = local.find((path) => path.length > 1 && text.includes(path))
  if (found) return `명령의 글 안에 맥 경로 ${found} 가 있다`
  if (TILDE.test(text) || /\$\{?HOME\b/.test(text)) return "명령의 글 안에 홈 폴더(~, $HOME)가 있다"
  const absolute = strayAbsolute(text)
  if (absolute) return `명령의 글 안에 맥 경로 ${absolute} 가 있다`
  // 괄호, `||`, `&` 가 있으면 cd 가 어디까지 듣는지 글만으로 알 수 없다
  const branching = /\|\||[()\x60{}]|(?<![<>&])&(?![>&])/.test(text)
  let dir: string | null = here
  for (const step of text.split(/&&|;|\n/)) {
    for (const path of upPaths(step)) {
      if (dir === null || path.includes("$") || !inside(resolve(dir, path))) return `명령의 글 안의 ${path} 가 워크트리 밖을 가리킬 수 있다`
    }
    if (/^\s*cd\s*$/.test(step)) return "명령의 글이 홈 폴더로 옮긴다"
    if (!/\b(cd|pushd|popd)\b/.test(step)) continue
    const target: string | undefined = /^\s*cd\s+(["']?)([^\s"'$*?\\\x60|&<>-][^\s"'$*?\\\x60|&<>]*)\1\s*$/.exec(step)?.[2]
    dir = dir === null || branching || target === undefined ? null : resolve(dir, target)
    if (dir !== null && !inside(dir)) return `명령의 글이 워크트리 밖 ${target} 로 옮긴다`
  }
  return null
}

const outside = (rel: string): boolean => rel === ".." || rel.startsWith("../") || isAbsolute(rel)

// 있는 파일의 경로가 링크를 따라 워크트리 밖으로 나가는지. 나가기 전에 node_modules 를 거치면 아니다.
// 실제 자리는 운영체제에 묻는다(native). realpathSync 의 기본 구현은 링크 글의 `링크/..` 을 글자로만 풀어, 다른 자리를 내거나 끝나지 않는다
function leavesByLink(worktree: string, target: string): boolean {
  try {
    if (!outside(relative(realpathSync.native(worktree), realpathSync.native(target)))) return false
    let at = worktree
    const left = relative(worktree, target).split("/")
    // 40 은 Linux 가 한 경로에서 따라가는 링크 수의 상한이다
    for (let hops = 0; left.length > 0 && hops < 40;) {
      const name = left.shift() as string
      if (name === "node_modules") return false
      at = join(at, name)
      if (outside(relative(worktree, at))) return true
      if (!lstatSync(at).isSymbolicLink()) continue
      hops++
      const link = readlinkSync(at)
      left.unshift(...(isAbsolute(link) ? relative(worktree, link) : link).split("/"))
      at = isAbsolute(link) ? worktree : dirname(at)
    }
    return true
  } catch {
    // 없는 파일, 끊긴 링크, 경로가 아닌 긴 글
    return false
  }
}

// 원격으로 보낼 명령줄(머리 주석의 "보내는 명령줄"). worktree 는 실체 경로다. 바꿀 수 없으면 reason 을 낸다
export function remoteArgv(argv: string[], worktree: string, cwd: string, execPath: string = process.execPath, home: string = homedir()): { argv: string[]; dir: string } | { reason: string } {
  const real = (target: string) => {
    try {
      return realpathSync(target)
    } catch {
      return target
    }
  }
  const inside = (target: string) => {
    const rel = relative(worktree, real(target))
    return outside(rel) ? null : rel
  }
  const dir = inside(cwd)
  if (dir === null) return { reason: `작업 폴더 ${cwd} 가 워크트리 밖이다` }
  const here = join(worktree, dir)
  const out: string[] = []
  const localPath = (text: string) => [worktree, home].find((path) => path.length > 1 && text.includes(path))
  // `env X=1 bash -c ...` 처럼 앞에 다른 명령이 있어도 찾는다
  let textAt = argv.length
  for (let i = 0; i < argv.length && textAt === argv.length; i++) {
    const shell = shellCall(argv.slice(i))
    if (shell?.inline) textAt = i + shell.at
  }
  const text = argv.slice(textAt)
  const reason = shellReason(text.join("\n"), here, [worktree, home], (target) => inside(target) !== null)
  if (reason) return { reason }
  for (const [i, arg] of argv.slice(0, textAt).entries()) {
    if (i === 0 && (arg === execPath || (isAbsolute(arg) && basename(arg) === "node"))) {
      out.push("node")
      continue
    }
    const eq = /^(-|[A-Za-z_][A-Za-z0-9_]*=)/.test(arg) ? arg.indexOf("=") : -1
    const head = eq >= 0 ? arg.slice(0, eq + 1) : ""
    const value = eq >= 0 ? arg.slice(eq + 1) : arg
    const stray = (local: string) => argReason(local, eq >= 0 && value.startsWith("-"), (path) => inside(resolve(cwd, path)) !== null)
    if (!isAbsolute(value) || (i > 0 && systemArg(value))) {
      const found = localPath(value)
      if (found) return { reason: `명령의 글 안에 맥 경로 ${found} 가 있다` }
      // .. 로 워크트리 밖을 가리키는 상대 경로는 원격 임시 폴더 밖이라 뜻이 달라진다
      if (value.split("/").includes("..")) {
        if (inside(resolve(cwd, value)) === null) return { reason: `상대 경로 ${value} 가 워크트리 밖을 가리킨다` }
      } else if (eq < 0 && !isAbsolute(value) && (i > 0 || value.includes("/")) && leavesByLink(worktree, resolve(here, value))) {
        return { reason: `상대 경로 ${value} 의 링크가 워크트리 밖을 가리킨다` }
      }
      const why = stray(value)
      if (why) return { reason: `인자 ${arg} 에 ${why}` }
      out.push(arg)
      continue
    }
    // `/경로1:/경로2` 처럼 이어 붙인 값은 앞의 경로만 바꾼다. 통째로 풀면 뒤 조각의 .. 이 앞의 경로를 지운다
    const first = value.split(":", 1)[0]
    const rel = inside(first)
    if (rel === null) return { reason: `맥 경로 ${value} 를 원격 경로로 바꿀 수 없다` }
    // 셸 글이 cd 한 뒤 이 값을 쓰면 상대 경로가 다른 곳을 가리킨다
    if (text.length > 0) return { reason: `셸에 넘기는 맥 경로 ${value} 를 원격 경로로 바꿀 수 없다` }
    // ./ 를 붙인다. 첫 조각이면 sh 가 PATH 에서 찾고, --import 값이면 node 가 패키지 이름으로 읽기 때문이다
    const moved = relative(here, join(worktree, rel)) || "."
    const local = moved + value.slice(first.length)
    const rest = localPath(local)
    if (rest) return { reason: `명령의 글 안에 맥 경로 ${rest} 가 있다` }
    const why = stray(local)
    if (why) return { reason: `인자 ${arg} 에 ${why}` }
    out.push(head + (moved === "." || moved.startsWith("../") ? local : `./${local}`))
  }
  return { argv: [...out, ...text], dir }
}

// 끝 표시 해석. ssh 의 종료 코드와 표시로 결과를 정한다(머리 주석의 "결과")
export function judge(sshCode: number, started: boolean, exitCode: number | null): RunResult {
  if (exitCode !== null) return { kind: "result", code: exitCode }
  if (sshCode === SSH_FAILED && !started) return { kind: "unavailable", reason: "접속하지 못했다(ssh 종료 코드 255)" }
  if (sshCode === SETUP_FAILED && !started)
    return { kind: "unavailable", reason: "원격 준비(임시 폴더, 전송, git 저장소, node 버전, 의존성 설치, JDK, Gradle 캐시, 브라우저)가 실패했다(종료 코드 70)" }
  if (sshCode === MEMORY_REFUSED && !started) return { kind: "unavailable", reason: "원격 메모리가 모자라 받지 않았다", refused: true }
  if (started) return { kind: "unavailable", reason: `검사가 도는 중 연결이 끊겼다(ssh 종료 코드 ${sshCode})` }
  return { kind: "unavailable", reason: `검사를 시작하지 못했다(ssh 종료 코드 ${sshCode})` }
}

// 보낼 파일 목록(워크트리 기준 상대 경로). 지워진 추적 파일은 뺀다. 폴더는 넣지 않는다.
// git 이 폴더 하나로 내는 하위 모듈과 중첩 저장소는 그 안의 목록을 이어 붙인다. 받아 오지 않아 빈 하위 모듈은 보낼 파일이 없다.
// .git 이 없는데 파일이 든 폴더는 git 이 무엇을 무시하는지 알려 주지 않는다. 파일을 뺀 채 보내지 않도록 던지고, 검사는 맥에서 돈다
type ListGit = (
  file: string,
  args: string[],
  opts: { encoding: "utf8"; maxBuffer: number; env?: NodeJS.ProcessEnv },
) => {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

// git 훅에서 물려받은 GIT_DIR 류는 바깥 저장소를 가리켜, 중첩 저장소에서도 바깥 목록을 읽게 한다
function nestedEnv(): NodeJS.ProcessEnv {
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, GIT_OBJECT_DIRECTORY: _objects, GIT_COMMON_DIR: _common, GIT_PREFIX: _prefix, ...env } = process.env
  return env
}

export function packList(worktree: string, listGit: ListGit = spawnSync): string[] {
  const seen = new Set<string>()
  const bare: string[] = []
  const list = (dir: string, env?: NodeJS.ProcessEnv) => {
    const done = listGit("git", ["-C", dir ? join(worktree, dir) : worktree, "ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env })
    if (done.status !== 0) throw new Error(`보낼 파일을 읽지 못했다: ${done.stderr || done.error}`)
    for (const given of done.stdout.split("\0")) {
      if (!given) continue
      const name = `${dir && `${dir}/`}${given.replace(/\/$/, "")}`
      if (seen.has(name)) continue
      let folder: boolean
      try {
        folder = lstatSync(join(worktree, name)).isDirectory()
      } catch {
        continue
      }
      if (!folder) seen.add(name)
      else if (existsSync(join(worktree, name, ".git"))) list(name, nestedEnv())
      else if (readdirSync(join(worktree, name)).length > 0) bare.push(name)
    }
  }
  list("")
  // 추적하던 파일이 폴더로 바뀐 자리는 git 이 그 안의 파일도 따로 낸다
  const names = [...seen]
  const unread = bare.find((folder) => !names.some((name) => name.startsWith(`${folder}/`)))
  if (unread !== undefined) throw new Error(`${unread} 폴더에 파일이 있지만 .git 이 없어 보낼 파일을 정할 수 없다`)
  return names
}

// 파일 목록을 tar 로 묶는다. macOS 의 확장 속성과 ._ 파일은 넣지 않는다
export function pack(worktree: string, files: string[]): Buffer {
  const extra = process.platform === "darwin" ? ["--no-mac-metadata", "--no-xattrs"] : []
  const done = spawnSync("tar", ["-cf", "-", ...extra, "-C", worktree, "--null", "-T", "-"], {
    input: files.join("\0"),
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    maxBuffer: 1024 * 1024 * 1024,
  })
  if (done.status !== 0) throw new Error(`tar 로 묶지 못했다: ${done.stderr?.toString() || done.error}`)
  return done.stdout
}

// 루트 package-lock.json 의 sha256. has 는 depsPlan 과 같이 보낼 파일인지다. git 이 무시해 보내지 않는 lock 은 원격에 없으므로 없는 것으로 본다
export function lockHash(worktree: string, has: (path: string) => boolean): string | null {
  const lock = join(worktree, "package-lock.json")
  if (!has("package-lock.json") || !existsSync(lock)) return null
  return createHash("sha256").update(readFileSync(lock)).digest("hex")
}

// remote.deps 의 폴더마다 lock 파일로 패키지 관리자를 정하고 캐시 이름에 쓸 해시와 필요한 pnpm 버전을 읽는다.
// has 는 보낼 파일인지다. git 이 무시해 보내지 않는 lock 파일은 없는 것으로 본다. orch doctor 의 준비 목록도 쓴다
export function depsPlan(worktree: string, dirs: string[], has: (path: string) => boolean): Deps[] {
  return dirs.map((dir) => {
    const at = (name: string) => (dir === "." ? name : `${dir}/${name}`)
    const locks = ["package-lock.json", "pnpm-lock.yaml"].filter((name) => has(at(name)))
    if (locks.length > 1) return { dir, error: `${locks.join(" 과 ")} 이 함께 있어 npm 과 pnpm 중 무엇으로 설치할지 알 수 없다` }
    if (locks.length === 0) {
      const other = ["yarn.lock", "bun.lock", "bun.lockb", "npm-shrinkwrap.json"].find((name) => has(at(name)))
      return { dir, error: other ? `${other} 은 지원하지 않는다. package-lock.json 이나 pnpm-lock.yaml 이 있어야 한다` : "lock 파일(package-lock.json 이나 pnpm-lock.yaml)이 없다" }
    }
    const manager = locks[0] === "pnpm-lock.yaml" ? "pnpm" : "npm"
    try {
      const hash = createHash("sha256")
        .update(readFileSync(join(worktree, at(locks[0]))))
        .digest("hex")
      const pkg = JSON.parse(readFileSync(join(worktree, at("package.json")), "utf8"))
      // packageManager 가 없으면 pnpm 11 부터 devEngines.packageManager 를 보고 다른 버전을 내려받는다
      const engine = pkg?.devEngines?.packageManager
      const declared: unknown = pkg?.packageManager ?? (engine === undefined ? undefined : `${engine?.name}@${engine?.version}`)
      if (declared === undefined) return { dir, manager, hash }
      // `pnpm@12.25.1+sha512.…` 의 해시는 버전이 아니다
      const [, name, version] = /^([a-z]+)@(\d+\.\d+\.\d+[^+]*)(?:\+.*)?$/.exec(String(declared)) ?? []
      if (name !== manager) return { dir, error: `package.json 의 packageManager ${JSON.stringify(declared)} 가 ${locks[0]} 과 맞지 않거나 12.25.1 처럼 정확한 버전이 아니다` }
      return { dir, manager, hash, version }
    } catch (e) {
      return { dir, error: `package.json 이나 ${locks[0]} 을 읽지 못했다: ${(e as Error).message}` }
    }
  })
}

// 맥에서 이미 아는 설치할 수 없는 폴더의 이유. 있으면 runRemote 가 보내지 않고 끝낸다. 원격 셸 본문도 같은 이유로 70 이다
export function depsFailure(deps: Deps[]): RunResult | null {
  for (const one of deps) {
    if ("error" in one) return { kind: "unavailable", reason: `원격 준비가 실패했다(종료 코드 ${SETUP_FAILED}). 설정의 remote.deps 폴더 ${one.dir}: ${one.error}` }
  }
  return null
}

// 별칭이 ssh 설정에서 가리키는 실제 호스트. 접속하지 않는다(`ssh -G`). 읽지 못하면 null
export function sshHostname(alias: string): string | null {
  const done = spawnSync("ssh", ["-G", alias], { encoding: "utf8", timeout: 10_000 })
  if (done.status !== 0) return null
  const line = done.stdout.split("\n").find((row) => row.startsWith("hostname "))
  return line ? line.slice("hostname ".length).trim() : null
}

export function record(repo: string, row: RemoteRecord): void {
  try {
    // orch 루트는 ORCH_DIR 를 보지 않는 기본 자리다(머리 주석의 「기록」)
    stateFile({ repo, dir: "" }, "remote-runs.jsonl").write((path) => appendFileSync(path, `${JSON.stringify(row)}\n`))
  } catch (e) {
    process.stderr.write(`heavy-slot: 원격 실행 기록을 남기지 못했다: ${(e as Error).message}\n`)
  }
}

// 기록에 남기는 command 의 앞 글자 수(remote-runs.schema.ts)
const COMMAND_KEEP = 500

export function shortCommand(argv: string[]): string {
  const command = argv.join(" ")
  return command.length > COMMAND_KEEP ? `${command.slice(0, COMMAND_KEEP)}… (전체 ${command.length}자)` : command
}

export function recordBase(worktree: string, host: string, hostname: string | null, argv: string[]): Omit<RemoteRecord, "result"> {
  return { at: new Date().toISOString(), repo: mainCheckout(worktree), worktree, host, hostname: hostname ?? host, command: shortCommand(argv) }
}

// ssh 의 표준 오류를 읽어 끝 표시(머리 주석의 원격 셸 7)를 찾는다. 표시 줄은 write 로 내지 않고, 나머지 줄은 그대로 낸다.
// 검사가 줄바꿈 없이 끝낸 표준 오류 뒤에 표시가 붙을 수 있다. 줄 안의 표시를 찾고 앞부분은 그대로 낸다
// onStart 는 시작 표시를 읽었을 때 부른다
export function markerReader(nonce: string, write: (text: string) => void, onStart: () => void = () => {}) {
  const marker = `orch-remote: ${nonce} `
  let started = false
  let exitCode: number | null = null
  let rest = ""
  const take = (line: string) => {
    const at = line.indexOf(marker)
    if (at >= 0) {
      if (at > 0) write(`${line.slice(0, at)}\n`)
      const word = line.slice(at + marker.length).trim()
      if (word === "start") {
        started = true
        onStart()
      } else if (/^exit \d+$/.test(word)) exitCode = Number(word.slice("exit ".length))
      return
    }
    write(`${line}\n`)
  }
  return {
    feed(chunk: string): void {
      rest += chunk
      let at = rest.indexOf("\n")
      while (at >= 0) {
        take(rest.slice(0, at))
        rest = rest.slice(at + 1)
        at = rest.indexOf("\n")
      }
    },
    // 끝에 줄바꿈 없이 남은 조각을 처리한다
    end(): void {
      if (rest) take(rest)
      rest = ""
    },
    started: () => started,
    exitCode: () => exitCode,
  }
}

// 열 때까지 글을 모아 두는 출력. 열지 않으면 버린다
export function heldOutput(write: (text: string) => void) {
  let held: string[] | null = []
  return {
    write(text: string): void {
      if (held) held.push(text)
      else write(text)
    },
    open(): void {
      const texts = held ?? []
      held = null
      for (const text of texts) write(text)
    },
  }
}

// 원격 셸 본문을 보내는 ssh 명령줄. 원격 입구가 이 명령에서 시작 표시 글을 찾으므로(머리 주석의 원격 셸 7) 본문을 읽을 수 있는 글 그대로 넘긴다
export function sshArgv(host: string, script: string): string[] {
  return ["ssh", ...SSH_OPTIONS, host, `sh -c ${shq(script)}`]
}

// 원격에서 명령을 돌린다. onSpawn 으로 ssh 프로세스를 넘겨 부르는 쪽이 신호를 받으면 그룹을 끄게 한다.
// guard 는 ssh 명령줄을 감싸는 지킴이(heavy-slot 의 GUARD)다. 지킴이는 fd 3 파이프가 닫히면(부른 쪽이 KILL 로 죽어도) ssh 그룹을 끈다
// argv 는 remoteArgv 로 바꾼 명령줄이고 dir 는 그 하위 폴더다
// quiet 면 거절된 시도의 표준 오류를 내지 않는다(머리 주석의 "결과")
export function runRemote(
  worktree: string,
  remote: Remote,
  argv: string[],
  dir: string,
  onSpawn: (child: ChildProcess) => void,
  guard: (argv: string[]) => string[] = (inner) => inner,
  quiet = false,
): Promise<RunResult> {
  let body: Buffer
  let files: string[]
  let deps: Deps[]
  const has = (path: string) => files.includes(path)
  try {
    files = packList(worktree)
    deps = depsPlan(worktree, remote.deps, has)
    const failed = depsFailure(deps)
    if (failed) return Promise.resolve(failed)
    body = pack(worktree, files)
  } catch (e) {
    return Promise.resolve({ kind: "unavailable", reason: (e as Error).message })
  }
  const nonce = randomBytes(12).toString("hex")
  const script = remoteScript(argv, nonce, {
    node: remote.node,
    jdk: remote.jdk,
    browsers: remote.browsers,
    lockHash: lockHash(worktree, has),
    gradleHash: gradleHash(worktree, files),
    dir,
    deps,
  })
  return new Promise((resolve) => {
    const [cmd, ...args] = guard(sshArgv(remote.host, script))
    const child = spawn(cmd, args, { stdio: ["pipe", "inherit", "pipe", "pipe"], detached: true })
    onSpawn(child)
    const out = heldOutput((text) => process.stderr.write(text))
    if (!quiet) out.open()
    const reader = markerReader(nonce, out.write, out.open)
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => reader.feed(chunk))
    // ssh 가 표준 입력을 다 읽기 전에 끝나면(접속 실패) EPIPE 가 온다. 종료 코드로 판단한다
    child.stdin?.on("error", () => {})
    child.stdin?.end(body)
    child.once("error", (e) => resolve({ kind: "unavailable", reason: `ssh 를 돌리지 못했다: ${e.message}` }))
    child.once("close", (code, signal) => {
      reader.end()
      const result = judge(code ?? (signal ? 128 : 1), reader.started(), reader.exitCode())
      if (!("refused" in result)) out.open()
      resolve(result)
    })
  })
}
