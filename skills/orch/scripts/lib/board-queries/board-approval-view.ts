// Claude Code 훅은 Node 내장 모듈을 불러올 수 없다. 최초 경로 확인만 별도 프로세스에서 하고
// 이후 파일은 훅이 건넨 파일 API 로 매번 읽는다. 경로를 보관하고 열린 대기를 고르는 것은 이 모듈이 맡는다.
import { httpsLink } from "../../core/approvals.ts"
import type { Approval } from "../../core/approvals.ts"

type BoardApproval = Pick<Approval, "id" | "version" | "kind" | "title" | "createdAt" | "terminal" | "item" | "step" | "then" | "real" | "command" | "links"> & {
  preview: { path: string } | null
  file: string
  sha?: string
  run?: string
}
type Result = Pick<Approval, "id" | "version" | "title" | "note"> & { file: string; action: string; at: string }
type ApprovalView = { open: BoardApproval[]; results?: Result[]; error?: never } | { open?: never; results?: never; error: string }

function openApprovals(source: string, file: string): ApprovalView {
  if (!String(source || "").trim()) return { open: [] }
  let data
  try {
    data = JSON.parse(source)
  } catch (error) {
    return { error: (error as Error).message }
  }
  if (!data || !Array.isArray(data.entries)) return { error: "승인 파일 꼴이 틀려요" }
  // 창은 저장 파일 전체가 유효한지 검사하는 대신 그릴 수 있는 열린 항목만 골라 왔다.
  const open = data.entries
    .filter((e): e is Approval => e && e.state === "open" && typeof e.id === "string" && Number.isInteger(e.version) && typeof e.title === "string")
    .sort((a, b) => a.version - b.version)
    .map(({ id, version, kind, title, createdAt, run, terminal, item, step, then, real, command, preview, links }) => ({
      file,
      sha: preview?.sha256,
      id,
      version,
      kind,
      title,
      createdAt,
      terminal,
      item,
      step,
      then,
      real,
      command,
      // 창은 저장 검사를 거치지 않은 파일도 읽으므로 https 주소만 링크로 넘긴다. 링크 칸이 없는 옛 기록은 빈 배열이다
      links: Array.isArray(links) ? links.filter((link): link is string => typeof link === "string" && httpsLink(link)) : [],
      ...(id.startsWith("decision-") && typeof run === "string" ? { run } : {}),
      preview: preview && { path: preview.path },
    }))
  // 메일함을 확인할 때 쓸 nonce와 발신자 정보는 창에 전달하지 않는다.
  const results = data.entries
    .filter(
      (e): e is Approval =>
        e && typeof e.id === "string" && Number.isSafeInteger(e.version) && typeof e.title === "string" && typeof e.press?.at === "string" && ["approve", "revise", "decline"].includes(e.press.action),
    )
    .map(({ id, version, title, note, press }) => ({ id, version, title, note: typeof note === "string" ? note : null, file, action: press.action, at: press.at }))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 5)
  return results.length ? { open, results } : { open }
}

type BoardFiles = {
  exists: (file: string) => Promise<boolean>
  read: (file: string) => Promise<string>
}

// 승인 파일이 처음부터 없는 저장소에서 경로를 다시 묻는 간격(읽은 횟수). 물을 때마다 프로세스를 띄운다
const ASK_AGAIN = 12

// 주 checkout 을 바꾸거나 창을 열 때 만든다. 파일이 있는 동안에는 같은 경로를 쓰고, 없으면 경로를 다시 묻는다.
// 상태 파일을 새 자리로 옮기면 기억한 경로의 파일이 없어진다. 다시 묻지 않으면 승인 대기가 없는 것처럼 보인다
export async function boardApprovalReader(repo: string, pluginRoot: string, run: (argv: string[]) => Promise<string>, files: BoardFiles): Promise<() => Promise<ApprovalView>> {
  const ask = async (): Promise<string> => {
    const found = (await run(["node", "--disable-warning=ExperimentalWarning", pluginRoot + "/skills/orch/scripts/lib/board-queries/board-approvals.ts", repo])).trim()
    if (!found.startsWith("/")) throw new Error("승인 파일 경로를 찾지 못했어요")
    return found
  }
  let file = await ask()
  let missing = 0
  let seen = false
  let lost = ""
  return async () => {
    if (!(await files.exists(file))) {
      // 있던 파일이 없어졌으면 바로, 처음부터 없었으면 가끔 다시 묻는다. 묻지 못하면 앞 경로를 쓰고, 다시 물을 때까지 읽지 못했다고 한다
      if (seen || ++missing % ASK_AGAIN === 0) {
        try {
          file = await ask()
          lost = ""
        } catch (error) {
          lost = (error as Error).message
        }
      }
      seen = false
      if (!(await files.exists(file))) return lost ? { error: lost } : { open: [] }
    }
    seen = true
    lost = ""
    return openApprovals(await files.read(file), file)
  }
}
