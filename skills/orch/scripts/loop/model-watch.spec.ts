// 루프 부모의 하루 한 번 모델 감지(scripts/loop/model-watch.ts). 실제 codex 와 gh 는 부르지 않는다.
// codex 와 git 은 프로세스를 띄우지 않는 exec 가짜가 답한다. codex 는 CODEX_BIN 경로마다 정해 둔 목록을 내고, 없는 경로는 실행 실패다.
// git 은 origin 기본 브랜치(main)의 표 파일(originTable)를 받아 보여 주는 것만 흉내 낸다. 루프는 표를 고치거나 PR 을 열지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { repoGit, repoTop } from "../../tests/helpers/repo-git.ts"
import { MODEL_ROWS } from "../core/model-table.ts"
import { withRun } from "../lib/proc.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { recordHistory } from "../lib/launch/launch-history.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { orchDir } from "../lib/paths.ts"
import { BOARD_SKIPPED, boardDecisions, boardWriter, FIRST_COMPARE, newModels, olderList, readWatch, rowsFromSource, TABLE_PATH, WATCH_MS, watchModels, type Notice } from "./model-watch.ts"

const DAY = WATCH_MS
const entry = (slug: string, description: string, visibility = "list") => ({ slug, visibility, description, supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }] })
// 2026-11-20 의 목록 모양. gpt-6.2-astra 는 기준점에 넣지 않는 첫 비교 대상이다
const TODAY = [
  entry("gpt-6.2-sol", "Fast, go-to model for coding and everyday work."),
  entry("gpt-6.2-astra", "Our most capable model for complex coding and professional work."),
  entry("gpt-6.1-terra", "Efficient model that excels at visual understanding and computer use."),
  entry("gpt-6.1-sol", "Previous generation model for coding and everyday work."),
  entry("gpt-6-sol", "Legacy model for coding and everyday work."),
  entry("gpt-6-luna", "Fast and affordable model for easier tasks."),
  entry("gpt-reserve", "Hidden.", "hide"),
]

let tmp: string
let saved: NodeJS.ProcessEnv
// CODEX_BIN 경로마다 codex debug models 가 낼 목록과 종료 코드
let codexes: Map<string, { models: unknown[]; code: number }>
// origin 기본 브랜치의 표 파일. null 이면 받을 것이 없다
let originTable: string | null
// exec 와 run 으로 부른 명령
let calls: string[][]

beforeEach(() => {
  tmp = tempDir("model-watch-")
  saved = { ...process.env }
  // git 밖 저장소의 기본 보드는 홈에 생긴다. 실제 홈의 보드를 건드리지 않게 임시 홈을 쓴다
  process.env.HOME = join(tmp, "home")
  codexes = new Map()
  originTable = null
  calls = []
})
afterEach(() => {
  process.env = saved
})

function codexList(models: unknown[], code = 0): void {
  const bin = join(tmp, `codex-${codexes.size}`)
  codexes.set(bin, { models, code })
  process.env.CODEX_BIN = bin
}

const result = (code: number, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })

const exec = (argv: string[], _opts: RunOptions = {}): RunResult => {
  calls.push(argv)
  if (argv[0] === process.env.CODEX_BIN) {
    const codex = codexes.get(argv[0])
    return codex ? result(codex.code, `${JSON.stringify({ models: codex.models })}\n`) : result(127, "", `spawn ${argv[0]} ENOENT\n`)
  }
  const args = argv[0] === "git" && argv[1] === "-C" ? argv.slice(3) : argv.slice(1)
  if (argv[0] === "git" && args[0] === "symbolic-ref") return result(0, "origin/main\n")
  if (argv[0] === "git" && args[0] === "fetch") return result(0)
  if (argv[0] === "git" && args[0] === "show") return originTable !== null && args[1] === `origin/main:${TABLE_PATH}` ? result(0, originTable) : result(128, "", "fatal: invalid object name\n")
  return repoGit((args) => result(127, "", `모르는 명령: ${args.join(" ")}\n`))(argv)
}

// 보드 위치는 work-board 가 git 으로 찾는다. git 을 띄우지 않고 `.git` 폴더로 정한다
const boarded = <T>(action: () => T): T => withGitTop((cwd) => repoTop(cwd) ?? "", action)

// 보드 파일을 둘 저장소. `.git` 폴더 하나로 git 저장소로 보이게 한다
function boardRepo(): string {
  const dir = join(tmp, "boarded")
  mkdirSync(join(dir, ".git"), { recursive: true })
  return dir
}

function watch(repo: string, now: number, file = join(tmp, "machine", "model-watch.json"), board?: (id: string, title: string) => string | null): Notice[] {
  const notices: Notice[] = []
  withRun(exec, () => watchModels(repo, { stateFile: file, now, exec, notify: (n) => notices.push(n), ...(board ? { board } : {}) }))
  return notices
}

describe("새 모델", () => {
  test("첫 목록을 기준점으로 두고 FIRST_COMPARE 만 새 모델로 알린다", () => {
    const state = newModels(
      { checked_at: null, baseline: null, models: null, found: [], decided: {}, repos: {} },
      TODAY.map((m) => ({ slug: m.slug, visibility: m.visibility, description: m.description, efforts: ["low"] })),
    )
    assert.deepEqual(FIRST_COMPARE, ["gpt-6.2-astra"])
    assert.ok(!state.baseline!.includes("gpt-6.2-astra"))
    assert.ok(state.baseline!.includes("gpt-6.2-sol"))
    assert.ok(!state.baseline!.includes("gpt-reserve"))
    assert.deepEqual(state.found, ["gpt-6.2-astra"])
  })

  test("하루 한 번 보고, 같은 모델은 한 번만 알리고, 그 뒤 나타난 현재 세대만 알린다", () => {
    const repo = join(tmp, "other")
    mkdirSync(repo)
    codexList(TODAY)
    const t0 = Date.parse("2026-11-20T00:00:00Z")
    assert.deepEqual(
      watch(repo, t0).map((n) => n.kind),
      ["MODEL-NEW"],
    )
    // 24시간 안에는 목록을 다시 읽지 않는다
    codexList([...TODAY, entry("gpt-6.2-nova", "New family.")])
    assert.deepEqual(watch(repo, t0 + DAY - 1), [])
    const next = watch(repo, t0 + DAY)
    assert.deepEqual(next, [{ kind: "MODEL-NEW", text: "gpt-6.2-nova New family." }])
    // 옛 세대로 표시된 모델과 숨긴 모델은 새 모델이 아니다
    codexList([...TODAY, entry("gpt-6.2-nova", "New family."), entry("gpt-5-old", "Legacy model."), entry("gpt-x", "Hidden.", "hide")])
    assert.deepEqual(watch(repo, t0 + 2 * DAY), [])
  })

  test("codex 가 없거나 실패해도 알리지 않고 다음 날 다시 본다", () => {
    const repo = join(tmp, "other")
    mkdirSync(repo)
    process.env.CODEX_BIN = join(tmp, "missing-codex")
    const file = join(tmp, "machine", "model-watch.json")
    assert.deepEqual(watch(repo, 1000, file), [])
    assert.equal(readWatch(file).checked_at, 1000)
    assert.equal(readWatch(file).baseline, null)
    codexList(TODAY)
    assert.deepEqual(watch(repo, 2000, file), [])
    assert.deepEqual(
      watch(repo, 1000 + DAY, file).map((n) => n.kind),
      ["MODEL-NEW"],
    )
  })

  // 2026-11-22 이 머신의 감지 기록을 덮은 목록이다. codex-cli 0.166.0 이 서버 목록을 받지 못할 때 내는 실행 파일의 기본 목록과 같다
  const BUILT_IN_0166 = [
    entry("gpt-6-astra", "Frontier intelligence for the most demanding work."),
    entry("gpt-6.1-sol", "Latest workhorse model for coding."),
    entry("gpt-6.1-terra", "GPT-6.1 Terra Codex model."),
    entry("gpt-6-sol", "Previous generation workhorse model."),
    entry("gpt-6-luna", "Fast and affordable model for easier tasks."),
    entry("gpt-daybreak-blue-latest", "Latest frontier agentic coding model."),
    entry("gpt-5.5", "Legacy coding model."),
  ]

  test("이미 본 세대보다 낡은 목록은 저장된 목록을 덮지 않고 MODEL-LIST-OLDER 로 한 번 알린다", () => {
    const repo = join(tmp, "other")
    mkdirSync(repo)
    const file = join(tmp, "machine", "model-watch.json")
    codexList(TODAY)
    const t0 = Date.parse("2026-11-20T00:00:00Z")
    watch(repo, t0, file)
    codexList(BUILT_IN_0166)
    const notices = watch(repo, t0 + DAY, file)
    assert.deepEqual(
      notices.map((n) => n.kind),
      ["MODEL-LIST-OLDER"],
    )
    assert.match(notices[0].text, /gpt-6\.2-(sol|astra) 에서 gpt-6(\.1)?-(sol|astra) 로 낮아진/)
    const kept = readWatch(file)
    assert.equal(kept.checked_at, t0 + DAY, "읽은 시각은 써서 하루 한 번을 지킨다")
    assert.deepEqual(
      kept.models!.map((m) => m.slug),
      TODAY.map((m) => m.slug),
    )
    // 24시간 안에는 다시 알리지 않고, 다음 날 지금 목록을 읽으면 그대로 덮는다
    assert.deepEqual(watch(repo, t0 + DAY + 1, file), [])
    codexList([...TODAY, entry("gpt-6.3-sol", "Next sol.")])
    assert.deepEqual(
      watch(repo, t0 + 2 * DAY, file).filter((n) => n.kind === "MODEL-LIST-OLDER"),
      [],
    )
    assert.ok(readWatch(file).models!.some((m) => m.slug === "gpt-6.3-sol"))
  })

  test("감지 기록이 이미 낡은 목록이어도 기준점과 found 의 세대보다 낮으면 막는다. 목록에서 사라진 계열은 보지 않는다", () => {
    const models = (list: ReturnType<typeof entry>[]) => list.map((m) => ({ slug: m.slug, visibility: m.visibility, description: m.description, efforts: ["medium"] }))
    // 이 머신의 기록: 기준점에 gpt-6.2-sol, found 에 gpt-6.2-astra, models 는 이미 0.166.0 의 기본 목록
    const machine = { checked_at: 1, baseline: ["gpt-6.2-sol", "gpt-6.1-sol"], models: models(BUILT_IN_0166), found: ["gpt-6.2-astra"], repos: {} }
    assert.match(olderList(machine, models(BUILT_IN_0166)) ?? "", /gpt-6\.2-/)
    assert.equal(olderList(machine, models(TODAY)), null)
    // 높은 세대가 Previous generation 으로만 남고 현재 세대가 낮아진 목록도 낡은 목록이다(직접 선택 판정과 같은 isCurrent 기준)
    const demoted = [entry("gpt-6.2-sol", "Previous generation model."), entry("gpt-6.1-sol", "Latest workhorse."), entry("gpt-6.2-astra", "Most capable.")]
    assert.match(olderList({ ...machine, models: models(TODAY) }, models(demoted)) ?? "", /gpt-6\.2-sol 에서 gpt-6\.1-sol 로 낮아진/)
    // sol 만 남은 목록: astra 계열이 없어진 것은 낡은 목록의 근거로 삼지 않는다
    assert.equal(olderList(machine, models([entry("gpt-6.2-sol", "Fast.")])), null)
  })
})

describe("보드와 여러 저장소", () => {
  test("새 모델을 보드에 「새 모델 <이름>」 decide 항목으로 더하고 저장소마다 한 번 알린다", () => {
    const a = join(tmp, "a")
    const b = join(tmp, "b")
    mkdirSync(a)
    mkdirSync(b)
    codexList(TODAY)
    const written: string[] = []
    const board = (id: string, title: string) => {
      written.push(`${id} ${title}`)
      return null
    }
    assert.deepEqual(
      watch(a, 0, undefined, board).map((n) => n.kind),
      ["MODEL-NEW"],
    )
    // 다른 저장소의 루프는 목록을 다시 읽지 않고 저장된 목록으로 자기 보드에 알린다
    process.env.CODEX_BIN = join(tmp, "missing-codex")
    assert.deepEqual(
      watch(b, 1000, undefined, board).map((n) => n.kind),
      ["MODEL-NEW"],
    )
    assert.deepEqual(written, ["model-new-gpt-6-2-astra 새 모델 gpt-6.2-astra", "model-new-gpt-6-2-astra 새 모델 gpt-6.2-astra"])
    assert.deepEqual(watch(a, 2000, undefined, board), [])
    assert.equal(written.length, 2)
  })

  test("보드에 쓰지 못하면 MODEL-BOARD-FAIL 로 알린다", () => {
    const a = join(tmp, "a")
    mkdirSync(a)
    codexList(TODAY)
    const notices = watch(a, 0, undefined, () => "locked")
    assert.deepEqual(
      notices.map((n) => n.kind),
      ["MODEL-NEW", "MODEL-BOARD-FAIL"],
    )
    assert.equal(notices[1].text, "gpt-6.2-astra: locked")
  })

  test("기본 보드 기록은 그 저장소의 보드 파일에 항목을 더한다. 보드 파일이 없으면 건너뛴다", () => {
    const repo = boardRepo()
    const file = join(repo, ".orch", "board.json")
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(file, JSON.stringify({ updatedAt: new Date(0).toISOString(), items: [] }))
    assert.equal(
      boarded(() => boardWriter(repo)("model-new-gpt-6-3-sol", "새 모델 gpt-6.3-sol")),
      null,
    )
    const item = JSON.parse(readFileSync(file, "utf8")).items.find((i: { id: string }) => i.id === "model-new-gpt-6-3-sol")
    assert.deepEqual([item?.status, item?.title], ["decide", "새 모델 gpt-6.3-sol"])
    const bare = join(tmp, "bare")
    mkdirSync(bare)
    assert.equal(
      boarded(() => boardWriter(bare)("x", "y")),
      BOARD_SKIPPED,
    )
  })
})

describe("결정 기록", () => {
  test("한 저장소 보드에서 닫은 새 모델 항목은 머신에 결정으로 남아 다른 저장소에도, 보드를 옮긴 뒤에도 다시 올리지 않는다", () => {
    const a = join(tmp, "a")
    const b = join(tmp, "b")
    mkdirSync(a)
    mkdirSync(b)
    codexList(TODAY)
    const file = join(tmp, "machine", "model-watch.json")
    const written: string[] = []
    const board = (id: string) => {
      written.push(id)
      return null
    }
    let done = new Set<string>()
    const run = (repo: string, now: number) => {
      const notices: Notice[] = []
      withRun(exec, () => watchModels(repo, { stateFile: file, now, exec, notify: (n) => notices.push(n), board, decisions: () => ({ ids: done, via: `${repo}/board.json` }) }))
      return notices.map((n) => n.kind)
    }
    assert.deepEqual(run(a, 0), ["MODEL-NEW"])
    // 코디네이터가 a 의 보드에서 항목을 닫는다. 다음 틱(목록을 다시 읽지 않는 틱)에 결정으로 남는다
    done = new Set(["model-new-gpt-6-2-astra"])
    assert.deepEqual(run(a, 1000), [])
    assert.deepEqual(Object.keys(readWatch(file).decided), ["gpt-6.2-astra"])
    assert.equal(readWatch(file).decided["gpt-6.2-astra"].via, `${a}/board.json`)
    // 보드를 옮겨 닫힌 항목이 사라져도, 다른 저장소의 루프가 처음 봐도 다시 알리거나 보드에 더하지 않는다
    done = new Set()
    process.env.CODEX_BIN = join(tmp, "missing-codex")
    assert.deepEqual(run(b, 2000), [])
    assert.deepEqual(run(a, DAY), [])
    assert.deepEqual(written, ["model-new-gpt-6-2-astra"])
  })

  test("기본 결정 읽기는 그 저장소 보드의 done 항목을 내고, 보드 기록은 이미 있는 항목을 decide 로 되살리지 않는다", () => {
    const repo = boardRepo()
    const file = join(repo, ".orch", "board.json")
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        updatedAt: new Date(0).toISOString(),
        items: [
          { id: "model-new-gpt-6-2-astra", title: "새 모델 gpt-6.2-astra", status: "done" },
          { id: "model-new-gpt-6-3-sol", title: "새 모델 gpt-6.3-sol", status: "decide" },
        ],
      }),
    )
    assert.deepEqual([...boarded(() => boardDecisions(repo)).ids], ["model-new-gpt-6-2-astra"])
    assert.equal(
      boarded(() => boardWriter(repo)("model-new-gpt-6-2-astra", "새 모델 gpt-6.2-astra")),
      null,
    )
    const item = JSON.parse(readFileSync(file, "utf8")).items.find((i: { id: string }) => i.id === "model-new-gpt-6-2-astra")
    assert.equal(item.status, "done")
    assert.deepEqual([...boarded(() => boardDecisions(join(tmp, "none"))).ids], [])
  })
})

describe("보드 다시 쓰기", () => {
  test("보드 쓰기에 실패한 모델은 다음에 목록을 읽을 때 보드 쓰기만 다시 한다", () => {
    const a = join(tmp, "a")
    mkdirSync(a)
    codexList(TODAY)
    const written: string[] = []
    let fail = true
    const board = (id: string) => {
      if (fail) return "locked"
      written.push(id)
      return null
    }
    assert.deepEqual(
      watch(a, 0, undefined, board).map((n) => n.kind),
      ["MODEL-NEW", "MODEL-BOARD-FAIL"],
    )
    fail = false
    assert.deepEqual(watch(a, DAY, undefined, board), [])
    assert.deepEqual(written, ["model-new-gpt-6-2-astra"])
    assert.deepEqual(watch(a, 2 * DAY, undefined, board), [])
    assert.deepEqual(written, ["model-new-gpt-6-2-astra"])
  })
})

describe("낡은 표 행", () => {
  const NEXT = [...TODAY, entry("gpt-6.3-sol", "Fast, go-to model for coding.")]
  // 루프가 받는 것과 같은 표 파일의 글
  const SOURCE = readFileSync(join(import.meta.dirname, "..", "core", "model-table.ts"), "utf8")
  const SOL_ROWS = MODEL_ROWS.filter(({ candidates }) => candidates.some(({ model }) => model === "gpt-6.2-sol")).map(({ id }) => id)
  // 다른 체크아웃이 옛 세대를 쓰는 행을 기본 브랜치에 더한 글
  const ADDED = SOURCE.replace("export const MODEL_ROWS: readonly ModelRow[] = [\n", (head) => `${head}  { id: "impl-new", work: "새 일", candidates: [codex("gpt-6.2-sol", "medium")], basis: "" },\n`)

  test("표 파일의 글에서 읽은 행과 후보는 데이터의 값과 같다", () => {
    assert.deepEqual(
      rowsFromSource(SOURCE),
      MODEL_ROWS.map(({ id, candidates }) => ({ id, candidates })),
    )
    assert.deepEqual(rowsFromSource("export const OTHER = []\n"), [])
  })

  test("표 파일이 없는 저장소는 원격을 보지 않고 번들의 표로 알리고, 글을 읽지 못한 저장소는 행을 알리지 않고 오류도 내지 않는다", () => {
    const none = join(tmp, "none")
    mkdirSync(none)
    codexList(NEXT)
    const stale = (repo: string) => watch(repo, 0, join(tmp, `${basename(repo)}.json`), () => null).filter((n) => n.kind === "MODEL-TABLE-STALE").length
    assert.equal(stale(none), SOL_ROWS.length)
    assert.ok(!calls.some((argv) => argv.includes("fetch")))
    const broken = join(tmp, "broken")
    mkdirSync(join(broken, dirname(TABLE_PATH)), { recursive: true })
    writeFileSync(join(broken, TABLE_PATH), "export const MODEL_ROWS = other\n")
    assert.equal(stale(broken), 0)
  })

  test("옛 세대를 가리키는 행마다 MODEL-TABLE-STALE 을 한 번 보내고 새 세대마다 보드 항목 하나를 더한다", () => {
    const repo = join(tmp, "other")
    mkdirSync(repo)
    codexList(NEXT)
    const written: string[] = []
    const board = (id: string, title: string) => {
      written.push(`${id} ${title}`)
      return null
    }
    const stale = watch(repo, 0, undefined, board).filter((n) => n.kind === "MODEL-TABLE-STALE")
    assert.ok(SOL_ROWS.length > 0)
    assert.deepEqual(
      stale.map((n) => n.text),
      SOL_ROWS.map((row) => `${row} gpt-6.2-sol → gpt-6.3-sol`),
    )
    assert.deepEqual(
      written.filter((w) => w.startsWith("model-table-")),
      ["model-table-gpt-6-3-sol 모델 표를 gpt-6.3-sol 로 바꿀 때"],
    )
    // 같은 내용은 다시 알리지 않는다
    assert.deepEqual(watch(repo, DAY, undefined, board), [])
    assert.equal(written.length, 2)
  })

  test("표 파일이 있는 저장소는 표를 고치지 않고, 다른 체크아웃이 기본 브랜치에 더한 옛 세대 행도 받아 알린다", () => {
    const repo = join(tmp, "fos")
    mkdirSync(join(repo, dirname(TABLE_PATH)), { recursive: true })
    writeFileSync(join(repo, TABLE_PATH), SOURCE)
    originTable = SOURCE
    codexList(NEXT)
    assert.equal(watch(repo, 0, undefined, () => null).filter((n) => n.kind === "MODEL-TABLE-STALE").length, SOL_ROWS.length)
    // 루프는 기본 브랜치를 받고 읽기만 한다. 커밋, 브랜치, push 를 하지 않는다
    const writes = calls.filter((argv) => argv[0] === "git" && argv.some((a) => ["add", "commit", "push", "branch", "checkout", "switch", "worktree"].includes(a)))
    assert.deepEqual(writes, [])
    assert.ok(calls.some((argv) => argv[0] === "git" && argv.includes("fetch")))
    // 다른 체크아웃이 옛 세대를 쓰는 행을 기본 브랜치에 더했다. 이 체크아웃의 파일은 그대로다
    originTable = ADDED
    assert.deepEqual(
      watch(repo, DAY, undefined, () => null),
      [{ kind: "MODEL-TABLE-STALE", text: "impl-new gpt-6.2-sol → gpt-6.3-sol" }],
    )
  })

  test("작업 브랜치만 받은 체크아웃도 기본 브랜치를 받아 그 표를 본다", () => {
    const repo = join(tmp, "single")
    mkdirSync(join(repo, dirname(TABLE_PATH)), { recursive: true })
    writeFileSync(join(repo, TABLE_PATH), SOURCE)
    // 기본 브랜치에만 옛 세대 행이 더해졌다
    originTable = ADDED
    codexList(NEXT)
    const stale = watch(repo, 0, undefined, () => null)
      .filter((n) => n.kind === "MODEL-TABLE-STALE")
      .map((n) => n.text)
    assert.ok(stale.includes("impl-new gpt-6.2-sol → gpt-6.3-sol"))
    // refspec 를 적어 받아야 --single-branch 체크아웃에도 origin/main 이 생긴다. 생기는 것은 git 이 맡는다
    const fetch = calls.find((argv) => argv[0] === "git" && argv[3] === "fetch")
    assert.deepEqual(fetch, ["git", "-C", repo, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"])
  })

  test("보드가 없어 건너뛴 항목은 기록하지 않아, 보드를 나중에 만들면 다음에 목록을 읽을 때 더한다. Run 알림은 한 번이다", () => {
    const repo = join(tmp, "other")
    mkdirSync(repo)
    codexList(NEXT)
    const written: string[] = []
    let ready = false
    const board = (id: string) => {
      if (!ready) return BOARD_SKIPPED
      written.push(id)
      return null
    }
    assert.ok(watch(repo, 0, undefined, board).some((n) => n.kind === "MODEL-TABLE-STALE"))
    assert.deepEqual(written, [])
    ready = true
    assert.deepEqual(watch(repo, DAY, undefined, board), [])
    assert.deepEqual(written.sort(), ["model-new-gpt-6-2-astra", "model-table-gpt-6-3-sol"])
  })
})

describe("Claude 새 세대", () => {
  const CURRENT = { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5", fable: "claude-fable-5-2" }
  const TABLE = [
    "export const MODEL_ROWS: readonly ModelRow[] = [",
    '  { id: "simple-apply", work: "문서", candidates: [claude("claude-sonnet-5-5", "low")], basis: "근거" },',
    '  { id: "ui-design", work: "시안", candidates: [claude("claude-opus-5-5", "high")], basis: "근거" },',
    '  { id: "review", work: "리뷰", candidates: [claude("claude-sonnet-5-5", "high"), codex("gpt-6.2-sol", "medium")], basis: "근거" },',
    "]",
    "",
  ].join("\n")

  function claudeRepo(name = "claude-repo"): string {
    const repo = join(tmp, name)
    mkdirSync(join(repo, dirname(TABLE_PATH)), { recursive: true })
    writeFileSync(join(repo, TABLE_PATH), TABLE)
    originTable = TABLE
    return repo
  }
  let dispatched = 0
  function launched(repo: string, modelId: string | null, model = modelId): void {
    withRun(exec, () => recordLaunch(repo, { dispatch: `ctx_${++dispatched}`, terminal: null, worktree: repo, run: null, agent: "claude", model, effective: { agent: "claude", modelId } }))
  }
  function claudeWatch(repo: string, now: number, written: string[] = []): Notice[] {
    const notices: Notice[] = []
    const board = (id: string, title: string) => {
      written.push(`${id} ${title}`)
      return null
    }
    withRun(exec, () => watchModels(repo, { stateFile: join(tmp, "machine", "model-watch.json"), now, exec, board, currentClaude: CURRENT, notify: (n) => notices.push(n) }))
    return notices
  }

  test("지금 세대가 5.5 이고 띄우기 기록에 5.6 이 있으면 알림과 보드 항목을 한 번만 낸다. Codex 목록을 읽지 못해도 낸다", () => {
    const repo = claudeRepo()
    process.env.CODEX_BIN = join(tmp, "missing-codex")
    launched(repo, "claude-sonnet-5-6")
    launched(repo, "claude-sonnet-5-6")
    const written: string[] = []
    const first = claudeWatch(repo, 0, written)
    assert.deepEqual(first, [
      {
        kind: "MODEL-TABLE-STALE",
        text: "claude-sonnet-5-5 → claude-sonnet-5-6 (바꿀 곳: 지금 세대 scripts/core/model-names.ts 의 CURRENT_FAMILY_IDS, 모델 표 scripts/core/model-table.ts 의 행 simple-apply, review, 같은 파일의 등급, 한도 대체, 단가)",
      },
    ])
    assert.deepEqual(written, ["model-table-claude-sonnet-5-6 모델 표를 claude-sonnet-5-6 로 바꿀 때"])
    // Claude 감지는 원격에 접속하지 않는다
    assert.deepEqual(
      calls.filter((argv) => argv.includes("fetch")),
      [],
    )
    assert.deepEqual(claudeWatch(repo, DAY, written), [])
    assert.equal(written.length, 1)
  })

  test("같은 모델은 저장소마다 한 번씩 알리고, 하루가 지나기 전에는 기록을 다시 보지 않는다", () => {
    const repo = claudeRepo()
    const other = claudeRepo("claude-other")
    assert.deepEqual(claudeWatch(repo, 0), [])
    launched(repo, "claude-opus-5-6")
    launched(other, "claude-opus-5-6")
    assert.deepEqual(claudeWatch(repo, DAY - 1), [])
    assert.equal(claudeWatch(repo, DAY).length, 1)
    assert.equal(claudeWatch(other, DAY).length, 1)
  })

  test("같거나 낮은 세대, 날짜가 붙은 같은 세대, 꼴이 다른 ID, 후보가 아닌 계열, 읽지 못한 ID 로는 알리지 않는다", () => {
    const repo = claudeRepo()
    for (const id of ["claude-opus-5-5", "claude-opus-5", "claude-fable-5-2-20261001", "claude-3-7-sonnet-20250219", "claude-opus-5-6[1m]", "opus", "<synthetic>", "claude-haiku-6"]) launched(repo, id)
    // 모델 ID 를 읽지 못한 띄우기는 model 칸에 표의 ID 가 남는다. 근거로 쓰지 않는다
    launched(repo, null, "claude-opus-9")
    const written: string[] = []
    assert.deepEqual(claudeWatch(repo, 0, written), [])
    assert.deepEqual(written, [])
  })

  test("날짜가 붙은 새 세대는 날짜를 뺀 ID 로 알리고, 계열마다 가장 높은 세대 하나만 알린다", () => {
    const repo = claudeRepo()
    for (const id of ["claude-opus-5-6", "claude-opus-6-20270101"]) launched(repo, id)
    const written: string[] = []
    assert.equal(claudeWatch(repo, 0, written).length, 1)
    assert.deepEqual(written, ["model-table-claude-opus-6 모델 표를 claude-opus-6 로 바꿀 때"])
  })

  test("띄우기 기록이 정리된 뒤에도 띄우기 이력에 남은 새 세대를 알린다", () => {
    const repo = claudeRepo()
    withRun(exec, () => recordHistory(repo, { dispatch: "ctx_old", at: "2026-12-23T00:00:00Z", terminal: null, worktree: repo, run: null, effective: { modelId: "claude-opus-5-6" } }))
    assert.equal(claudeWatch(repo, 0).length, 1)
  })

  test("띄우기 기록을 읽지 못해도 Codex 감지는 돈다", () => {
    const repo = claudeRepo()
    codexList(TODAY)
    const dir = join(
      withRun(exec, () => join(orchDir(repo), "state")),
      "launched-workers",
    )
    mkdirSync(join(dir, ".."), { recursive: true })
    writeFileSync(dir, "폴더가 아니다")
    const notices: Notice[] = []
    assert.throws(() => withRun(exec, () => watchModels(repo, { stateFile: join(tmp, "machine", "model-watch.json"), now: 0, exec, board: () => null, notify: (n) => notices.push(n) })))
    assert.ok(notices.some((n) => n.kind === "MODEL-NEW"))
  })
})
