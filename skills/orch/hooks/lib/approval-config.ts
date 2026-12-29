// 승인 기록이 있어야 도는 명령의 설정(approval 절)을 읽는다. 머신 설정과 저장소 설정의 목록을 합친다.
//
// Bash 훅(block-unapproved.ts)과 진입점의 사전 확인(lib/bash-rules.ts)이 부른다. 설정 모듈(lib/config.ts, core/config-keys.ts)은 읽는 데만 수십 ms 가 걸려 불러오지 않고, 이 절만 직접 본다.
// 받는 값은 core/config-keys.ts 의 APPROVAL 과 같다(block-unapproved.spec.ts 가 같은 표본으로 대조한다).
// 파일이 없거나 절이 없으면 꺼진 것이다. 파일을 읽지 못하거나 값이 틀리면 problems 에 이유를 담고, 읽은 값은 그대로 쓴다.

import { readFileSync } from "node:fs"
import { DEFAULT_SKIP_OPTIONS, isOptionName, shapeWords } from "../../scripts/core/approval-command.ts"
import { machineConfigPath } from "../../scripts/lib/machine/machine.ts"
import { readRepoConfig } from "./repo-config.ts"

export type ApprovalSettings = { shapes: string[][]; skip: string[]; problems: string[] }

const KEYS = ["commands", "skip_options"]
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function readInto(file: string, found: ApprovalSettings, text?: string): void {
  let config: unknown
  try {
    config = JSON.parse(text ?? readFileSync(file, "utf8"))
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException
    if (code !== "ENOENT" && code !== "ENOTDIR") found.problems.push(`${file}: ${message.split("\n")[0]}`)
    return
  }
  const problem = (path: string, why: string) => found.problems.push(`${file}: approval${path} 는 ${why}`)
  const body = isObject(config) ? config.approval : undefined
  if (body === undefined) return
  if (!isObject(body)) {
    problem("", "객체여야 한다")
    return
  }
  for (const key of Object.keys(body)) if (!KEYS.includes(key)) problem(`.${key}`, "모르는 키다")
  const list = (key: string, take: (item: unknown) => boolean) => {
    const value = body[key]
    if (value === undefined) return
    if (!Array.isArray(value)) problem(`.${key}`, "문자열 목록이어야 한다")
    else for (const [i, item] of value.entries()) if (!take(item)) problem(`.${key}[${i}]`, "받을 수 없는 값이다")
  }
  list("commands", (item) => {
    const words = shapeWords(item)
    if (words) found.shapes.push(words)
    return words !== null
  })
  list("skip_options", (item) => {
    if (!isOptionName(item)) return false
    found.skip.push(item)
    return true
  })
}

export function approvalSettings(dirs: Iterable<string>): ApprovalSettings {
  const settings: ApprovalSettings = { shapes: [], skip: [...DEFAULT_SKIP_OPTIONS], problems: [] }
  const files = new Set([machineConfigPath()])
  readInto(machineConfigPath(), settings)
  for (const dir of new Set(dirs)) {
    const found = readRepoConfig(dir)
    if (found && !files.has(found.file)) {
      files.add(found.file)
      readInto(found.file, settings, found.text)
    }
  }
  return settings
}

// 설정을 찾는 폴더. 세션을 띄운 폴더의 저장소가 켰으면 다른 폴더로 옮긴 뒤에도 지킨다
export const sessionDirs = (cwd: string): string[] => [cwd, ...(process.env.CLAUDE_PROJECT_DIR ? [process.env.CLAUDE_PROJECT_DIR] : [])]
