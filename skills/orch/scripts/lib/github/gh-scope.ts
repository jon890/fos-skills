// 쓰기 한 번이 어느 캐시까지 비우는지 정한다. 쓰기가 바꾸는 범위(writeScopes)의 표시를 새 값으로 바꾸고, 캐시 파일은 자기가 기대는
// 범위(readScopes)의 표시를 함께 적어 둔다. 읽을 때 표시가 하나라도 달라졌으면 그 캐시를 쓰지 않는다(gh-budget.ts 의 entryUsable).
//
// 범위는 셋이다.
//   pr-<번호>  그 PR 이나 이슈(번호를 함께 쓴다)를 바꾸는 쓰기
//   branches   브랜치 내용이나 base 를 옮기는 쓰기(머지, update-branch, base 변경). 다른 PR 의 충돌 여부, 변경 파일, base, 상태까지 바꿀 수 있다
//   any        범위를 아는 모든 쓰기. 목록과 실행 조회처럼 어느 PR 이 들었는지 모르는 조회가 기댄다
// 무엇을 바꾸는지 모르는 쓰기는 writeScopes 가 null 이고, 부르는 쪽이 저장소 캐시를 모두 비운다. 조건부 요청의 기록(gh-etag.ts)만 남는다.
// 표시는 cache/ 안의 scope-<이름> 파일이다. 모두 비울 때 함께 지워지고, 그때는 generation 이 바뀌어 옛 캐시가 살아나지 않는다.
// 옛 버전은 표시를 모른다. 좁은 쓰기가 쓸 수 없게 된 캐시 파일을 지워 옛 버전도 읽지 않게 한다.

const NUMBER = /^\d+$/
// 다른 PR 이 머지되거나 브랜치가 옮겨져도 그대로인 필드. head 브랜치를 함께 쓰는 PR 이 있어 headRefOid 는 넣지 않는다
const STEADY_FIELDS = new Set(["author", "body", "createdAt", "headRefName", "isCrossRepository", "isDraft", "labels", "number", "title", "url"])
// PR 이나 이슈에 쓰는 일로 바뀌지 않는 저장소 필드
const REPO_FIELDS = new Set(["name", "nameWithOwner", "owner", "url", "visibility"])

function value(args: readonly string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    for (const name of names) {
      if (args[i] === name) return args[i + 1]
      if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1)
    }
  }
}

function numberOf(target: string | undefined): string | null {
  if (!target) return null
  if (NUMBER.test(target)) return target
  return /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/(?:pull|issues)\/(\d+)\/?$/.exec(target)?.[1] ?? null
}

// REST 경로 repos/<owner>/<repo>/(pulls|issues)/<번호>[/<나머지>]
function restTarget(args: readonly string[]): { kind: string; number: string; tail: string } | null {
  const path = args.slice(1).find((arg) => /^\/?repos\//.test(arg))
  const found = /^\/?repos\/[^/]+\/[^/]+\/(pulls|issues)\/(\d+)(?:\/([^?]*))?(?:\?.*)?$/.exec(path ?? "")
  return found ? { kind: found[1], number: found[2], tail: found[3] ?? "" } : null
}

const only = (fields: string | undefined, known: ReadonlySet<string>) => fields !== undefined && fields.split(",").every((field) => known.has(field))

// 이 조회의 캐시가 기대는 범위. 빈 목록은 범위를 아는 쓰기로는 바뀌지 않는다는 뜻이다
export function readScopes(args: readonly string[]): string[] {
  const command = args.slice(0, 2).join(" ")
  if (command === "repo view" && only(value(args, "--json"), REPO_FIELDS)) return []
  if (command === "api user") return []
  if (command === "pr view" || command === "pr checks") {
    const number = numberOf(args[2])
    if (!number) return ["any"]
    return command === "pr view" && only(value(args, "--json"), STEADY_FIELDS) ? [`pr-${number}`] : [`pr-${number}`, "branches"]
  }
  const target = args[0] === "api" ? restTarget(args) : null
  if (!target) return ["any"]
  return ["comments", "reviews"].includes(target.tail) ? [`pr-${target.number}`] : [`pr-${target.number}`, "branches"]
}

// 이 쓰기가 바꾸는 범위. 확실하지 않으면 null 이다
export function writeScopes(args: readonly string[]): string[] | null {
  const own = (number: string | null, moves = false) => (number ? [`pr-${number}`, "any", ...(moves ? ["branches"] : [])] : null)
  switch (args.slice(0, 2).join(" ")) {
    case "pr comment":
    case "pr ready":
    case "pr review":
    case "issue comment":
    case "issue close":
      return own(numberOf(args[2]))
    case "pr merge":
      return own(numberOf(args[2]), true)
    case "pr edit":
      return own(
        numberOf(args[2]),
        args.some((arg) => arg.startsWith("--base") || arg.startsWith("-B")),
      )
  }
  const target = args[0] === "api" ? restTarget(args) : null
  if (!target) return null
  const method = value(args, "-X", "--method")?.toUpperCase() ?? "POST"
  if (target.kind === "pulls" && target.tail === "update-branch" && method === "PUT") return own(target.number, true)
  if (target.kind === "issues" && ["comments", "assignees", "labels"].includes(target.tail)) return own(target.number)
  if (target.kind === "pulls" && ["comments", "reviews", "requested_reviewers"].includes(target.tail)) return own(target.number)
  if (target.kind === "issues" && target.tail === "" && method === "PATCH") {
    // 제목과 본문만 고치는 쓰기다. 다른 필드나 파일 입력이 있으면 상태를 바꿀 수 있다
    const fields = args.filter((_, i) => ["-f", "-F", "--field", "--raw-field"].includes(args[i - 1]))
    const inputs = args.some((arg) => /^(--input|--field=|--raw-field=|-[fF].)/.test(arg))
    if (!inputs && fields.length > 0 && fields.every((field) => /^(title|body)=/.test(field))) return own(target.number)
  }
  return null
}
