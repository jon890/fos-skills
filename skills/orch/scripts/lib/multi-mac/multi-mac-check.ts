#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// 두 맥 경계의 설치 점검이다. 협업할 저장소에서 에이전트의 Bash 로 실행한다.
//
//   node skills/orch/scripts/lib/multi-mac/multi-mac-check.ts [--repo <디렉터리>]
//
// 줄마다 `OK <항목>: ...` 또는 `FAIL <항목>: ...` 를 낸다. FAIL 이 하나라도 있으면 종료 코드 1, 모두 OK 면 0 이다.
// 실제 orca 를 원격으로 부르지 않는다. 허용과 차단은 같은 판정 함수에 합성 호출을 넣어 확인한다.
// 실제 인스턴스 사이의 허용과 차단은 이 점검이 양쪽 인스턴스에서 OK 인 뒤 코디네이터가 인스턴스마다 아래로 확인한다. 정식 훅으로 바꾸는 중이면 확인을 마친 뒤 임시 훅을 지운다.
//   1. 등록한 상대 코디네이터로 테스트 메시지를 send 하면 통과한다. 허용 목록 밖 저장소에서 보내면 거부한다
//   2. `orca terminal list --environment <상대>` 를 훅이 거부한다
//   3. 훅이 보지 못하는 하위 프로세스의 호출을 래퍼가 막는다. 아래가 126 이다
//      node -e "process.exit(require('child_process').spawnSync('orca',['terminal','list','--on','<상대>'],{stdio:'inherit'}).status)"; echo $?

import { accessSync, constants, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isMain } from "../../../../../modules/kit/is-main.ts"
import { BASH_RULES } from "../../../hooks/lib/bash-rules.ts"
import { CONFIG_FILE, judgeOrca, judgeShell, loadMachinePolicy, loadRepoConfig, machinePolicyFile, orcaCall, repoConfigFile, repoIdentity, type ConfigFile } from "../distribution/multi-mac-policy.ts"
import { isFile } from "../fs.ts"
import { agentOf, realOrca } from "./orca-wrapper.ts"
import { readListedWords } from "../private-words.ts"
import { canonical, selectBundle } from "../install-record.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const HOOKS_JSON = resolve(HERE, "..", "..", "..", "hooks", "hooks.json")
// 래퍼 폴더(<번들>/skills/orch/scripts/lib/multi-mac)에서 번들 루트까지 다섯 단계다
const bundleOfGuard = (dir: string) => resolve(dir, "..", "..", "..", "..", "..")

function versionOf(bundle: string): string | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(bundle, ".claude-plugin", "plugin.json"), "utf8")).version
    return typeof value === "string" && value.trim() ? value : null
  } catch {
    return null
  }
}

// 맨 앞 래퍼가 지금 설치본의 래퍼인지 본다. 같으면 null, 다르면 까닭을 낸다.
// 옛 버전 래퍼는 옛 정책 파일 이름을 읽어 교차 맥 send 를 막는다(2026-12-07 실측). 그래서 래퍼 꼴만 보지 않고 버전을 대조한다.
// 프로필마다 설치 경로가 달라질 수 있어 버전을 먼저 보고, 버전을 읽지 못하면 경로로 본다
export function wrapperMismatch(wrapperDir: string, env: NodeJS.ProcessEnv): string | null {
  const own = bundleOfGuard(HERE)
  const chosen = selectBundle(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), own)
  const current = "error" in chosen ? own : chosen.bundle
  const wrapper = bundleOfGuard(wrapperDir)
  const [have, want] = [versionOf(wrapper), versionOf(current)]
  if (have !== null && want !== null) return have === want ? null : `맨 앞 래퍼의 버전 ${have} 가 지금 설치본 ${want} 와 다르다(${wrapperDir})`
  return canonical(wrapper) === canonical(current) ? null : `맨 앞 래퍼가 지금 설치본(${current})의 래퍼가 아니다(${wrapperDir})`
}

type Line = { ok: boolean; name: string; detail: string }

// 옛 이름(multi-mac.json)의 이전 안내다. 새 이름만 있거나 둘 다 없으면 null 이다
export function legacyNotice(f: ConfigFile): string | null {
  if (f.legacy === "only-old") return `옛 이름 ${f.old} 을 읽었다. ${CONFIG_FILE} 로 이름을 옮긴다(mv '${f.old}' '${join(dirname(f.old), CONFIG_FILE)}')`
  if (f.legacy === "both") return `새 이름과 옛 이름이 함께 있어 새 이름만 읽는다. 옛 파일 ${f.old} 를 지운다`
  return null
}

const words = (...xs: string[]) => xs.map((text) => ({ text, dynamic: false }))

function firstOrca(pathValue: string): string | null {
  for (const dir of pathValue.split(":")) {
    const candidate = join(dir, "orca")
    // 셸은 폴더와 실행 권한이 없는 파일을 넘어간다
    if (!isFile(candidate)) continue
    try {
      accessSync(candidate, constants.X_OK)
      return realpathSync(candidate)
    } catch {
      // 다음 폴더
    }
  }
  return null
}

export function hooksRegistered(file = HOOKS_JSON, rules: readonly { file: string }[] = BASH_RULES): string | null {
  try {
    return missingHook(JSON.parse(readFileSync(file, "utf8")), rules)
  } catch (e) {
    return `hooks.json 을 읽지 못했다: ${(e as Error).message}`
  }
}

type Hooks = { hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>> }

// 빠진 훅. 모두 있으면 null. 모양이 틀린 파일이면 던진다
function missingHook(data: Hooks, rules: readonly { file: string }[]): string | null {
  const has = (event: string, file: string, matcher?: string) =>
    (data.hooks?.[event] ?? []).some((g) => (matcher === undefined || g.matcher === matcher) && (g.hooks ?? []).some((h) => h.command?.includes(file)))
  // 0.630.0 까지의 hooks.json 은 규칙을 직접 등록했다. 그 뒤로는 진입점이 규칙 목록에서 골라 부른다
  const throughGate = has("PreToolUse", "bash-gate.ts", "Bash") && rules.some((rule) => rule.file === "block-cross-mac.ts")
  if (!throughGate && !has("PreToolUse", "block-cross-mac.ts", "Bash")) return "PreToolUse(Bash) 에 block-cross-mac.ts 가 없다"
  if (!has("SessionStart", "multi-mac-env.ts")) return "SessionStart 에 multi-mac-env.ts 가 없다"
  return null
}

export function check(repoDir: string, env: NodeJS.ProcessEnv = process.env): Line[] {
  const out: Line[] = []
  const add = (ok: boolean, name: string, detail: string) => out.push({ ok, name, detail })
  const agent = agentOf(env)
  add(agent === "claude", "에이전트", agent === "claude" ? "Claude Code 의 Bash 다" : "CLAUDECODE=1 이 아니다. 정식 경계를 확인한 에이전트는 Claude Code 뿐이다")
  const hooks = hooksRegistered()
  add(hooks === null, "훅 등록", hooks ?? "PreToolUse(Bash) 와 SessionStart 에 두 맥 훅이 있다")
  const override = env.ORCH_MULTI_MAC_POLICY
  add(!override, "정책 경로", override ? `ORCH_MULTI_MAC_POLICY(${override})가 정책 경로를 바꿨다. 테스트용 변수라 실제 세션에서는 비운다` : "~/.config/orch/peer-boundary.json 을 읽는다")
  const policyFile = machinePolicyFile()
  const policyNotice = legacyNotice(policyFile)
  if (policyNotice) add(false, "머신 정책 이름", policyNotice)
  const policy = loadMachinePolicy(policyFile.file)
  add(policy.ok, "머신 정책", policy.ok ? `role=${policy.value.role}, 상대 ${policy.value.peers.length}곳, 허용 저장소 ${policy.value.repos.length}곳` : policy.error)
  // 설치된 플러그인 버전마다 경로가 달라 이 파일의 폴더가 아니라 래퍼 폴더 꼴로 본다
  const first = firstOrca(env.PATH ?? "")
  const wrapped = first !== null && dirname(first).endsWith(join("skills", "orch", "scripts", "lib", "multi-mac"))
  const stale = wrapped ? wrapperMismatch(dirname(first), env) : null
  add(
    wrapped && stale === null,
    "PATH 의 orca",
    first === null
      ? "PATH 에 orca 가 없다"
      : !wrapped
        ? `맨 앞 orca 가 래퍼가 아니다(${first}). 머신 정책을 둔 뒤 새 세션에서 다시 확인한다`
        : stale !== null
          ? `${stale}. 새 세션을 열면 SessionStart 훅이 옛 래퍼를 PATH 에서 뺀다`
          : `지금 설치본의 래퍼가 맨 앞이다(${first})`,
  )
  const real = realOrca(env.PATH ?? "")
  add(real !== null, "진짜 orca", real ?? "PATH 에서 래퍼가 아닌 orca 를 찾지 못했다")
  if (!policy.ok) return out
  const secretWords = readListedWords()
  const needWords = policy.value.role === "company"
  add(
    !needWords || secretWords.length > 0,
    "비공개 낱말",
    secretWords.length > 0
      ? `${secretWords.length}개로 보낼 제목과 본문을 검사한다`
      : needWords
        ? "회사 맥인데 비공개 낱말 목록이 없거나 비었다. ~/.config/orch/private-words.txt 를 채운다"
        : "목록이 없어 제목과 본문의 낱말 검사를 건너뛴다",
  )
  const repo = repoIdentity(repoDir)
  const configFile = repoConfigFile(repoDir)
  const configNotice = legacyNotice(configFile)
  if (configNotice) add(false, "저장소 설정 이름", configNotice)
  const config = loadRepoConfig(configFile.file)
  add(config.ok, "저장소 설정", config.ok ? `${repo ?? "?"} 의 상대 ${config.value.peers.map((p) => p.environment).join(", ")}` : config.error)
  if (!config.ok) return out
  const ctx = { cwd: repoDir, agent: "claude", policy, repoConfig: config }
  // 등록한 상대마다 그 코디네이터로 가는 send 가 통과하는지 본다
  const refused = config.value.peers.flatMap((p) => {
    const verdict = judgeOrca(orcaCall(words("orchestration", "send", "--on", p.environment, "--to", p.coordinator, "--subject", "점검", "--body", "점검")), ctx)
    return verdict.allow ? [] : [`${p.environment}: ${verdict.reason}`]
  })
  add(refused.length === 0, "허용 판정", refused.length === 0 ? "등록한 상대 코디네이터로 가는 send 를 통과시킨다" : refused.join(" | "))
  const { environment } = config.value.peers[0]
  const blocked = [
    ["terminal list", judgeOrca(orcaCall(words("terminal", "list", "--environment", environment, "--json")), ctx)],
    ["미등록 수신처", judgeOrca(orcaCall(words("orchestration", "send", "--on", environment, "--to", "term_unregistered", "--body", "점검")), ctx)],
    ["ssh", judgeShell(`ssh ${policy.value.peers[0].addresses[0] ?? policy.value.peers[0].id} ls`, ctx)],
  ] as const
  const leaked = blocked.filter(([, v]) => v.allow).map(([n]) => n)
  add(leaked.length === 0, "차단 판정", leaked.length === 0 ? "상대 맥 조회, 미등록 수신처, 원격 셸을 막는다" : `막아야 할 호출을 통과시켰다: ${leaked.join(", ")}`)
  return out
}

// 명령이 낼 줄과 종료 코드. FAIL 이 하나라도 있으면 1 이다
export function checkReport(repoDir: string, env: NodeJS.ProcessEnv = process.env): { code: number; text: string } {
  const lines = check(repoDir, env)
  return { code: lines.every((l) => l.ok) ? 0 : 1, text: lines.map((l) => `${l.ok ? "OK" : "FAIL"} ${l.name}: ${l.detail}\n`).join("") }
}

if (isMain(import.meta.url, import.meta.main)) {
  const at = process.argv.indexOf("--repo")
  const repoDir = resolve(at > 0 && process.argv[at + 1] ? process.argv[at + 1] : process.cwd())
  const { code, text } = checkReport(repoDir)
  process.stdout.write(text)
  process.exitCode = code
}
