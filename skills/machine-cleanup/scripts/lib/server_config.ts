// 서버 설정 파일의 항목 이름과 형식. 항목의 뜻과 예는 references/server-config.md 가 소유한다.
// `host` 를 빼면 모두 선택이고, 적지 않은 항목은 조사와 정리에서 빠진다.
// 모르는 항목 이름은 오류다. 오타로 빠진 항목을 "적지 않은 항목" 으로 넘기면, 그 항목이 지키던 것이 정리 후보가 된다.
// 경로의 `~/` 는 서버 사용자의 홈이다.

export type Json = Record<string, any>

export class ConfigError extends Error {}

export const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr)
// `..` 이 든 경로는 문서에 적힌 자리와 실제 자리가 달라 읽는 사람이 확인하지 못한다
const isPath = (v: unknown): v is string => isStr(v) && /^(?:\/|~\/)[^/]/.test(v) && !/\/\/|[\n\0]/.test(v) && !v.split("/").some((part) => part === ".." || part === ".")
const isRelative = (v: unknown): v is string => isStr(v) && !v.startsWith("/") && !v.startsWith("~") && !v.split("/").includes("..")

// ssh 에 그대로 넘기는 접속 이름. `-` 로 시작하면 ssh 가 옵션으로 읽는다
export const isHostName = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_[][A-Za-z0-9_.@:%[\]/-]*$/.test(v)

type Check = { required?: boolean; ok: (v: any) => boolean; what: string }
export type Fields = Record<string, Check>

const STR = "비지 않은 문자열이어야 한다"
const PATH = "`/` 나 `~/` 로 시작하는 경로여야 한다(`.`, `..`, `//` 은 쓰지 않는다)"

// 통째로 백업 폴더일 수 없는 자리. 바로 아래 폴더를 하나씩 지우므로 여기를 적으면 시스템이나 사용자 폴더가 후보가 된다
const NOT_BACKUP_ROOT =
  /^\/(?:|bin|boot|dev|etc|home(?:\/[^/]+)?|lib|lib64|media|mnt|opt|proc|root|run|sbin|snap|srv|sys|tmp|usr|var|usr\/(?:bin|lib|local|sbin|share|src)|var\/(?:cache|lib|log|spool|tmp|www)|var\/lib\/(?:docker|containerd|containers|kubelet|snapd)(?:\/.*)?)\/*$/
export const isSystemFolder = (path: string): boolean => NOT_BACKUP_ROOT.test(path)

export const OWNED_IMAGE: Fields = {
  pattern: { required: true, ok: isStr, what: STR },
  owner: { required: true, ok: isStr, what: STR },
  keep: { ok: (v) => Number.isInteger(v) && v >= 0, what: "0 이상의 정수여야 한다" },
}
export const OWNED_PATH: Fields = {
  path: { required: true, ok: isPath, what: PATH },
  owner: { required: true, ok: isStr, what: STR },
}
export const CONTENT_TAG: Fields = {
  name: { required: true, ok: isStr, what: STR },
  files: { required: true, ok: isStrList, what: "문자열 목록이어야 한다" },
  length: { required: true, ok: (v) => Number.isInteger(v) && v > 0, what: "1 이상의 정수여야 한다" },
}
export const REPO: Fields = {
  path: { required: true, ok: isPath, what: PATH },
  survey_only: { ok: (v) => typeof v === "boolean", what: "true 나 false 여야 한다" },
  build_worktrees: { ok: isStrList, what: "문자열 목록이어야 한다" },
}
export const BACKUP: Fields = {
  root: { required: true, ok: (v) => isPath(v) && !isSystemFolder(v), what: `${PATH}. 시스템 폴더와 홈 폴더 자체는 쓸 수 없다` },
  rules: { ok: (v) => isPath(v) || isRelative(v), what: "문서 경로여야 한다. 상대 경로는 checkout 기준이다" },
  section: { ok: isStr, what: STR },
}
export const CONFIGURED_IMAGES: Fields = {
  compose: { ok: isStrList, what: "문자열 목록이어야 한다" },
  dockerfile: { ok: isStrList, what: "문자열 목록이어야 한다" },
  settings: { ok: isStrList, what: "문자열 목록이어야 한다" },
  content_tags: { ok: Array.isArray, what: "목록이어야 한다" },
}
export const HERMES: Fields = {
  container: { ok: isStr, what: STR },
  data: { required: true, ok: isPath, what: PATH },
  delete: { required: true, ok: (v) => isStrList(v) && v.includes("{session}"), what: '"{session}" 낱말이 든 명령 낱말 목록이어야 한다' },
  linked: { required: true, ok: (v) => isStrList(v) && v.length > 0, what: "명령 낱말 목록이어야 한다" },
}
export const TOP: Fields = {
  host: { required: true, ok: isHostName, what: "ssh 접속 이름이어야 한다" },
  aliases: { ok: (v) => Array.isArray(v) && v.every(isHostName), what: "ssh 접속 이름이나 주소 목록이어야 한다" },
  lock: { ok: isPath, what: PATH },
  checkout: { ok: isPath, what: PATH },
  daily_prune: { ok: (v) => isStr(v) && /^([01]\d|2[0-3]):[0-5]\d$/.test(v), what: '"HH:MM" 이어야 한다' },
  backup: { ok: isObj, what: "객체여야 한다" },
  owned_images: { ok: Array.isArray, what: "목록이어야 한다" },
  owned_paths: { ok: Array.isArray, what: "목록이어야 한다" },
  configured_images: { ok: isObj, what: "객체여야 한다" },
  repos: { ok: (v) => Array.isArray(v) && v.length > 0, what: "하나 이상 든 목록이어야 한다" },
  hermes: { ok: isObj, what: "객체여야 한다" },
}

function checkFields(value: unknown, fields: Fields, at: string, errors: string[]): void {
  if (!isObj(value)) {
    errors.push(`${at || "최상위"}: 객체여야 한다`)
    return
  }
  const name = (key: string) => (at ? `${at}.${key}` : key)
  for (const key of Object.keys(value)) if (!Object.hasOwn(fields, key)) errors.push(`${name(key)}: 모르는 항목이다. 쓸 수 있는 이름은 ${Object.keys(fields).join(", ")} 다`)
  for (const [key, check] of Object.entries(fields)) {
    if (value[key] === undefined) {
      if (check.required) errors.push(`${name(key)}: 꼭 적어야 한다. ${check.what}`)
    } else if (!check.ok(value[key])) errors.push(`${name(key)}: ${check.what}`)
  }
}

// 값을 검사한다. 틀린 곳을 모두 모아 던진다
export function validate(value: unknown): Json {
  const errors: string[] = []
  if (!isObj(value)) throw new ConfigError("최상위가 객체가 아니다")
  checkFields(value, TOP, "", errors)
  const each = (list: unknown, fields: Fields, at: string) => {
    if (Array.isArray(list)) for (const [i, item] of list.entries()) checkFields(item, fields, `${at}[${i}]`, errors)
  }
  each(value.owned_images, OWNED_IMAGE, "owned_images")
  each(value.owned_paths, OWNED_PATH, "owned_paths")
  each(value.repos, REPO, "repos")
  if (isObj(value.backup)) {
    checkFields(value.backup, BACKUP, "backup", errors)
    const { rules, section } = value.backup
    if ((rules === undefined) !== (section === undefined)) errors.push("backup: rules 와 section 은 함께 적는다")
    if (isRelative(rules) && value.checkout === undefined) errors.push("backup.rules: 상대 경로는 checkout 기준이라 checkout 도 적어야 한다")
  }
  if (isObj(value.configured_images)) {
    checkFields(value.configured_images, CONFIGURED_IMAGES, "configured_images", errors)
    each(value.configured_images.content_tags, CONTENT_TAG, "configured_images.content_tags")
    if (value.checkout === undefined) errors.push("configured_images: checkout 아래에서 찾으므로 checkout 도 적어야 한다")
  }
  if (isObj(value.hermes)) checkFields(value.hermes, HERMES, "hermes", errors)
  if (errors.length) throw new ConfigError(errors.join("\n"))
  return value
}

// 어느 서버의 설정인지 읽는 데 쓰는 항목이 틀렸는지 본다. 틀리면 "다른 서버의 설정" 이라는 판단을 믿을 수 없다
export const namesReadable = (value: Json): boolean => Object.keys(value).every((key) => Object.hasOwn(TOP, key)) && (value.aliases === undefined || TOP.aliases.ok(value.aliases))

// JSON 의 같은 객체에 두 번 적힌 항목 이름. JSON.parse 는 앞의 것을 말없이 버린다. text 는 JSON.parse 를 통과한 것이다
export function duplicateKey(text: string): string | null {
  const open: (Set<string> | null)[] = []
  for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"(\s*:)?|[{}[\]]/g)) {
    if (m[0] === "{") open.push(new Set())
    else if (m[0] === "[") open.push(null)
    else if (m[0] === "}" || m[0] === "]") open.pop()
    else if (m[2]) {
      const key = JSON.parse(`"${m[1]}"`) as string
      const seen = open.at(-1)
      if (seen?.has(key)) return key
      seen?.add(key)
    }
  }
  return null
}

// 적으면 더 정리할 수 있는 항목과 하는 일. 조사 보고가 적지 않은 것을 한 번 알린다
export const OPTIONAL_ITEMS: [string, string][] = [
  ["backup", "백업 폴더의 용도별 정리"],
  ["repos", "git 저장소의 머지된 브랜치와 끝난 워크트리"],
  ["hermes", "Hermes 에이전트의 오래된 세션"],
  ["configured_images", "설정이 가리켜 지우면 안 되는 Docker 이미지 구분"],
  ["owned_images", "자동 정리가 소유한 Docker 이미지 구분"],
  ["owned_paths", "자동 정리가 소유한 폴더 구분"],
  ["lock", "배포와 겹치지 않게 함께 잡을 잠금"],
]

// 서버에서 스크립트를 돌려야 조사하는 항목. 설정에 적었는데 조사하지 못하면 그 서버의 삭제를 모두 막는다
export const NODE_ITEMS = ["configured_images", "backup", "repos", "hermes"] as const
export const needsNode = (config: Json | null): string[] => NODE_ITEMS.filter((k) => config?.[k] !== undefined)
