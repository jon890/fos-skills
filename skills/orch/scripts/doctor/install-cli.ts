// `orch doctor install-cli`. 이 번들의 플러그인 루트 실행기 `bin/orch` 를 `~/.local/bin/orch` 에 복사해, Claude 세션 밖의 셸(Codex, 사람)에서도
// `orch` 를 부르게 한다. 같은 폴더에 docker 래퍼 `skills/orch/bin/docker-label` 도 `docker` 로 복사한다. 래퍼는 orch 워크트리 안의 docker 명령에
// dispatch 라벨을 붙인다(lib/launch/docker-wrapper.ts). 래퍼 사본은 옆의 orch 사본으로 번들을 고르므로 둘을 함께 깐다. Claude 세션의 Bash 는 플러그인 bin/ 이 PATH 에 들어가 이 설치가 필요 없다.
// worker 를 띄울 때(`orch worker launch`)는 worker 셸의 PATH 에 이 사본이 있어야 한다(lib/launch/worker-path.ts). PATH 에 그 폴더를 두는 설정은 비대화형 셸도 읽는 파일(zsh 는 ~/.zshenv)에 둔다.
// 실행기는 설치 기록을 따라가므로 사본은 한 번만 깔면 된다. 실행기 자체가 바뀌면 doctor 가 CLI-STALE 로 다시 깔라고 알린다.
//
// 사용법:
//     install-cli.ts [--target FILE]
//     --target  복사할 곳. 기본 ~/.local/bin/orch. 폴더가 없으면 만든다. docker 래퍼는 그 폴더의 docker 다
//
// 출력(stdout 한 줄):
//     CLI-INSTALLED <경로>   새로 깔았다
//     CLI-UPDATED <경로>     표지(fos-skills orch launcher)가 있는 기존 사본을 덮어 갱신했다. 내용은 같고 실행 권한만 없던 사본도 여기다
//     CLI-CURRENT <경로>     이미 같은 내용이고 실행 권한이 있다
//     CLI-CONFLICT <경로>    표지가 없는 다른 orch 가 있어 덮지 않았다. 종료 코드 1. 이때 docker 래퍼는 깔지 않는다
// 이어서 docker 래퍼 줄 하나(stdout):
//     DOCKER-INSTALLED <경로>, DOCKER-UPDATED <경로>, DOCKER-CURRENT <경로>   뜻은 위와 같다. 표지는 fos-skills docker wrapper 다
//     DOCKER-CONFLICT <경로> 표지가 없는 docker(진짜 docker 일 수 있다)나 링크가 있어 덮지 않았다. 종료 코드는 바꾸지 않고 stderr 에 이유를 낸다
// 셸 PATH 에 그 폴더가 없으면 stderr 에 PATH 에 더하라고 한 줄 남긴다. PATH 에서 다른 docker 가 먼저 잡히면 그 폴더를 앞에 두라고 한 줄 남긴다.
//
// 종료 코드: 0 깔았거나 이미 같다, 1 CLI-CONFLICT 나 쓰기 실패, 2 사용법 오류

import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { LAUNCHER_MARK as MARK } from "../lib/commands.ts"
import { renderHelp } from "../lib/help/format.ts"
import { INSTALL_CLI } from "../lib/help/doctor.ts"

const USAGE = "사용법: install-cli.ts [--target FILE]"
const LAUNCHER = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "bin", "orch")
// docker 래퍼 원본(skills/orch/bin/docker-label). 둘째 줄 표지가 DOCKER_MARK 다
const WRAPPER = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "docker-label")
const DOCKER_MARK = "fos-skills docker wrapper"

type Copy = { code: number; line: string; note?: string }

function runnable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// source 를 target 에 복사한다. 머리 주석의 판정 줄(prefix 가 CLI 나 DOCKER)을 돌려준다
function installCopy(source: string, target: string, mark: string, prefix: string, other: string): Copy {
  const text = readFileSync(source, "utf8")
  let verdict = `${prefix}-INSTALLED`
  let link = false
  try {
    link = lstatSync(target).isSymbolicLink()
  } catch {
    // 없으면 새로 깐다
  }
  // 대상이 없는 링크도 existsSync 는 false 라 lstat 으로 먼저 본다
  if (link) {
    // 링크를 따라가 덮으면 그 대상(다른 체크아웃의 파일일 수 있다)을 고친다
    return { code: 1, line: `${prefix}-CONFLICT ${target}`, note: `${target} 는 심볼릭 링크다. 덮지 않는다. 링크를 지운 뒤 다시 부른다` }
  }
  if (existsSync(target)) {
    let current = ""
    try {
      current = readFileSync(target, "utf8")
    } catch {
      // 읽지 못하는 파일은 실행기가 아니다
    }
    if (!current.slice(0, 400).includes(mark)) {
      return { code: 1, line: `${prefix}-CONFLICT ${target}`, note: `${target} 는 ${other}다. 덮지 않는다. 지우거나 --target 으로 다른 곳을 준다` }
    }
    if (current === text && runnable(target)) return { code: 0, line: `${prefix}-CURRENT ${target}` }
    verdict = `${prefix}-UPDATED`
  }
  try {
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
    chmodSync(target, 0o755)
  } catch (e) {
    return { code: 1, line: "", note: `${target} 에 쓰지 못했다: ${(e as Error).message}` }
  }
  return { code: 0, line: `${verdict} ${target}` }
}

// PATH 에서 먼저 잡히는 docker. 없으면 null
function firstDocker(): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue
    const file = join(dir, "docker")
    if (runnable(file)) return file
  }
  return null
}

export function main(argv: string[]): number {
  let values
  try {
    const options = { target: { type: "string" }, help: { type: "boolean", short: "h" } } as const
    values = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    process.stderr.write(`${USAGE}\ninstall-cli: ${(e as Error).message}\n다음: orch doctor install-cli --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(INSTALL_CLI)}\n`)
    return 0
  }
  if (!existsSync(LAUNCHER)) {
    process.stderr.write(`install-cli: 이 번들에 실행기가 없다: ${LAUNCHER}\n`)
    return 1
  }
  const target = resolve(values.target ?? join(homedir(), ".local", "bin", "orch"))
  const orch = installCopy(LAUNCHER, target, MARK, "CLI", "다른 orch ")
  if (orch.line) process.stdout.write(`${orch.line}\n`)
  if (orch.note) process.stderr.write(`install-cli: ${orch.note}\n`)
  if (orch.code !== 0) return orch.code
  const bin = dirname(target)
  let code = 0
  if (existsSync(WRAPPER)) {
    const dockerTarget = join(bin, "docker")
    const docker = installCopy(WRAPPER, dockerTarget, DOCKER_MARK, "DOCKER", "래퍼가 아닌 docker ")
    if (docker.line) process.stdout.write(`${docker.line}\n`)
    if (docker.note) process.stderr.write(`install-cli: ${docker.note}. docker 라벨은 붙지 않는다\n`)
    // 판정 줄이 없는 실패는 쓰기 실패다. DOCKER-CONFLICT 는 종료 코드를 바꾸지 않는다
    if (docker.code !== 0 && !docker.line) code = docker.code
    const first = docker.code === 0 ? firstDocker() : null
    if (first && dirname(first) !== bin && (process.env.PATH ?? "").split(delimiter).includes(bin)) {
      process.stderr.write(`install-cli: PATH 에서 docker 가 ${first} 로 먼저 잡힌다. 셸 설정(~/.zshenv)에서 ${bin} 를 그 폴더보다 앞에 둬야 docker 라벨이 붙는다\n`)
    }
  }
  if (!(process.env.PATH ?? "").split(delimiter).includes(bin)) {
    process.stderr.write(`install-cli: ${bin} 가 PATH 에 없다. 셸 설정(비대화형 셸도 읽는 ~/.zshenv 같은 것)에 export PATH="${bin}:$PATH" 를 더한다\n`)
  }
  return code
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
