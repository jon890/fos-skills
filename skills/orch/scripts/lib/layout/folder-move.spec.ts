// lib/layout/folder-move.ts 의 이름 바꾸기, 되돌리기, 죽은 일 끝내기를 임시 폴더와 메모리 git 에서 본다. 프로세스를 띄우지 않는다.
// 도중에 죽는 경우는 파일이 바뀐 직후마다 그때의 작업 폴더를 복사해 두고, 쥔 프로세스를 없는 pid 로 바꾼 뒤 다음 명령을 부른다.
// 옮기는 코드는 모두 동기라, 그 복사본이 그 지점에서 강제로 끝난 프로세스가 남기는 상태와 같다.
import assert from "node:assert/strict"
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { beforeEach, test } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { transact } from "../../../../../modules/work-board/store.ts"
import { fakePs } from "../../../tests/helpers/fake-ps.ts"
import { linkedWorktree } from "../../../tests/helpers/repo-git.ts"
import { FOLDER_MARKER_TEXT, folderState, StateUnavailable, workFolder } from "../folder-place.ts"
import {
  folderHeld,
  moveFolder,
  movePartsBeforeLaunch,
  movePartsHeld,
  moveParts,
  partsLeft,
  readFolderAsk,
  readFolderResult,
  setFolderAsk,
  setFolderHold,
  type FolderAnswer,
  type FolderResult,
} from "./folder-move.ts"
import { pathOf } from "../paths.ts"
import { withRun } from "../proc.ts"
import { withMoveProbe } from "../state-move.ts"
import { readState, stateFile } from "../state-layout.ts"
import { saveText, savedText } from "../fs.ts"
import { withFolderFile } from "../usage-mark.ts"
import { FOLDER_MARK, FOLDER_RECORD } from "../work-folder.ts"

const DEAD = 99_999_999
let git: MemoryGit
let repo = ""

const refuse = () => ({ code: 1, stdout: "", stderr: "", timedOut: false as const })
const inGit = <T>(body: () => T): T => withRun((argv, opts) => (argv[0] === "git" ? git.run(argv.slice(1), opts) : fakePs(refuse)(argv, opts)), body)

function put(rel: string, text = "{}\n"): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true })
  writeFileSync(join(repo, rel), text)
}

const read = (rel: string) => readFileSync(join(repo, rel), "utf8")

function track(...files: string[]): void {
  assert.equal(git.run(["add", "-f", ...files], { cwd: repo }).code, 0)
  assert.equal(git.run(["commit", "-m", "추적 파일"], { cwd: repo }).code, 0)
}

const status = () => git.run(["status", "--porcelain"], { cwd: repo }).stdout

const DATA = {
  "board.json": '{"items":[]}',
  "state/loop.json": "{}",
  "queue/launch-wait.json": "[]",
  "specs/a.md": "지시서\n",
  "store-gate/hold.json": '{"at":"x","reason":null}\n',
}

beforeEach(() => {
  git = new MemoryGit()
  repo = join(tempDir("folder-move-"), "repo")
  delete process.env.ORCH_DIR
  mkdirSync(repo, { recursive: true })
  assert.equal(git.run(["init"], { cwd: repo }).code, 0)
  put("a.txt", "코드\n")
  track("a.txt")
  mkdirSync(join(repo, ".git/info"), { recursive: true })
  writeFileSync(join(repo, ".git/info/exclude"), "/.orch/\n")
  for (const [name, text] of Object.entries(DATA)) put(`.orch/${name}`, text)
})

// 두 작업 폴더의 파일과 내용. 이동이 스스로 쓰는 store-gate 의 파일은 뺀다
function files(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(repo, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(repo, join(entry.parentPath, entry.name)))
      .filter((path) => /^\.(orch|foreman)/.test(path) && !/store-gate\/(folder-|root\.json|mover\.lock)/.test(path))
      .sort()
      .map((path) => [path, read(path)]),
  )
}

const named = (name: ".orch" | ".foreman", data: Record<string, string> = DATA) => Object.fromEntries(Object.entries(data).map(([rel, text]) => [`${name}/${rel}`, text]))
const MOVED = () => ({ ...named(".foreman"), ".orch": FOLDER_MARKER_TEXT })

const same = (actual: Record<string, string>, expected: Record<string, string>, message?: string) =>
  assert.deepEqual(actual, Object.fromEntries(Object.entries(expected).sort(([a], [b]) => (a < b ? -1 : 1))), message)

const move = (to: "new" | "old" = "new", recheck?: () => string | null) => inGit(() => moveFolder(repo, { to, recheck, waitMs: 50 }))

function done(answer: FolderAnswer): FolderResult {
  assert.equal(answer.kind, "done", JSON.stringify(answer))
  return (answer as { result: FolderResult }).result
}

const now = () => inGit(() => workFolder(repo, 0))

type Snap = { step: string; restore: () => void }

// action 이 파일을 바꾼 직후마다 두 작업 폴더를 복사해 둔 것. 되살릴 때 잠금을 쥔 프로세스를 죽은 것으로 바꾼다
function snapshots(action: () => void, meddle: (step: string) => void = () => {}): Snap[] {
  const store = tempDir("folder-move-snaps-")
  const steps: string[] = []
  const folders = [".orch", ".foreman"]
  withMoveProbe((step) => {
    meddle(step)
    const at = join(store, String(steps.length))
    mkdirSync(at)
    for (const name of folders) if (existsSync(join(repo, name))) cpSync(join(repo, name), join(at, name), { recursive: true })
    steps.push(step)
  }, action)
  return steps.map((step, n) => ({
    step: `${n}. ${step}`,
    restore() {
      for (const name of folders) {
        rmSync(join(repo, name), { recursive: true, force: true })
        if (existsSync(join(store, String(n), name))) cpSync(join(store, String(n), name), join(repo, name), { recursive: true })
        const owner = join(repo, name, "store-gate/mover.lock/owner")
        // inode가 재사용돼도 앞서 회수한 잠금과 이름이 겹치지 않도록 잠금마다 다른 토큰은 남긴다.
        if (existsSync(owner)) writeFileSync(owner, readFileSync(owner, "utf8").replace(/^\d+ /, `${DEAD} `))
      }
    },
  }))
}

// ---- 끝까지 가는 경우 ----

test("옮기면 폴더째 이름만 바뀌고, 옛 자리에 표지가 서고, git 상태가 비어 있고, 되돌리면 그사이 쓴 기록까지 옛 위치에서 읽힌다", () => {
  const before = files()
  assert.deepEqual([done(move()).outcome, now()], ["moved", ".foreman"])
  same(files(), MOVED())
  assert.deepEqual([status(), existsSync(join(repo, ".foreman", FOLDER_RECORD)), existsSync(join(repo, ".foreman", FOLDER_MARK))], ["", false, true])
  put(".foreman/specs/b.md", "옮긴 뒤의 지시서\n")
  const result = done(move("old"))
  assert.deepEqual([result.outcome, result.late, now(), status()], ["reverted", [], ".orch", ""])
  same(files(), { ...before, ".orch/specs/b.md": "옮긴 뒤의 지시서\n" })
  assert.deepEqual([existsSync(join(repo, ".foreman")), existsSync(join(repo, ".orch", FOLDER_MARK)), folderHeld(repo, ".orch")], [false, false, true])
  assert.equal(done(move()).outcome, "moved", "되돌린 뒤 다시 옮길 수 있다")
})

test("추적 파일 PR 을 받은 저장소는 옮긴 뒤와 되돌린 뒤 모두 추적 파일이 받은 자리에 있고 git 상태가 비어 있다", () => {
  put(".foreman/config.json", '{"a":1}\n')
  put(".foreman/hooks/merged.ts", "훅\n")
  put(".foreman/.DS_Store", "x")
  track(".foreman/config.json", ".foreman/hooks/merged.ts")
  const tracked = { ".foreman/config.json": '{"a":1}\n', ".foreman/hooks/merged.ts": "훅\n" }
  done(move())
  same(files(), { ...MOVED(), ...tracked })
  assert.equal(status(), "")
  done(move("old"))
  same(files(), { ...named(".orch"), ...tracked })
  assert.equal(status(), "")
  assert.equal(
    inGit(() => pathOf("hooks", repo)),
    join(repo, ".foreman/hooks"),
    "빈 .orch/hooks 가 남아 추적하는 훅을 가리지 않는다",
  )
})

test("추적 파일을 모으거나 돌려놓다 멈춘 뒤에도 추적하는 훅 폴더를 받은 자리에서 찾는다", () => {
  put(".foreman/hooks/merged.ts", "훅\n")
  track(".foreman/hooks/merged.ts")
  const check = (snaps: Snap[]) => {
    for (const snap of snaps) {
      snap.restore()
      const name = now()
      const hooks = inGit(() => pathOf("hooks", repo))
      assert.deepEqual(readdirSync(hooks), ["merged.ts"], `${snap.step} ${name}`)
    }
  }
  check(snapshots(() => done(move())))
  if (now() !== ".foreman") done(move())
  check(snapshots(() => done(move("old"))))
})

test("되돌리다 git 추적 목록을 읽지 못하면 추적 파일을 빠뜨린 채 끝내지 않고, 읽을 수 있게 되면 다음 명령이 받은 자리에 돌려놓는다", () => {
  put(".foreman/overlay.md", "설정\n")
  track(".foreman/overlay.md")
  const before = files()
  done(move())
  let broken = false
  const run = git.run.bind(git)
  git.run = (args, opts) => (broken && args.includes("ls-files") ? { code: 128, stdout: "", stderr: "fatal: index file corrupt\n", timedOut: false } : run(args, opts))
  const breaking = (step: string) => void (broken ||= step === "이름 되돌리기")
  assert.throws(
    () => withMoveProbe(breaking, () => move("old")),
    (error) => error instanceof StateUnavailable && /추적 목록을 읽지 못했다/.test(error.message),
  )
  assert.throws(now, StateUnavailable, "읽지 못하는 동안에는 끝난 것으로 보지 않는다")
  broken = false
  assert.equal(now(), ".orch")
  same(files(), before)
  assert.equal(status(), "")
})

test("git 저장소가 아닌 홈의 작업 폴더도 옮기고 되돌린다", () => {
  rmSync(join(repo, ".git"), { recursive: true })
  git = new MemoryGit()
  done(move())
  same(files(), MOVED())
  done(move("old"))
  same(files(), named(".orch"))
})

// ---- 시작하지 않는 경우 ----

test("조건이 어긋나거나, 도는 명령의 사용 표시가 남았거나, 다른 프로세스가 옮기는 중이면 파일을 하나도 바꾸지 않는다", () => {
  const exclude = () => read(".git/info/exclude")
  const [before, lines] = [files(), exclude()]
  const kept = (answer: FolderAnswer, reason: RegExp) => {
    assert.equal(answer.kind, "deferred")
    assert.match((answer as { reason: string }).reason, reason)
    same(files(), before)
    assert.deepEqual([exclude(), existsSync(join(repo, ".foreman")), now()], [lines, false, ".orch"])
  }
  kept(
    move("new", () => "worker 가 있다"),
    /worker 가 있다/,
  )
  const mark = join(repo, ".orch/store-gate", `${process.ppid}-1766900000000-x-0`)
  writeFileSync(mark, "")
  const answer = move()
  rmSync(mark)
  kept(answer, /0.05초 안에 끝나지 않았다/)
  mkdirSync(join(repo, ".orch/store-gate/mover.lock"))
  writeFileSync(join(repo, ".orch/store-gate/mover.lock/owner"), `${process.pid} ${Math.round(performance.timeOrigin)}-x`)
  const busy = move()
  rmSync(join(repo, ".orch/store-gate/mover.lock"), { recursive: true })
  kept(busy, /다른 프로세스가/)
})

test("죽은 프로세스가 남긴 사용 표시는 치우고 옮긴다", () => {
  put(`.orch/store-gate/${DEAD}-1766900000000-x-0`, "")
  done(move())
  same(files(), MOVED())
})

test(".gitignore 가 작업 폴더를 다시 살린 저장소는 표지가 커밋될 수 있어 돌려놓고 이유를 알린다", () => {
  put(".gitignore", "!.orch\n")
  track(".gitignore")
  const before = files()
  const answer = move()
  assert.match((answer as { reason: string }).reason, /무시하지 않는다/)
  same(files(), before)
  assert.equal(now(), ".orch")
})

// ---- 도중에 죽는 경우 ----

// 어느 지점에서 죽어도 다음 명령 하나로 옛 위치나 새 위치 가운데 하나가 되고, 파일은 그 위치의 것과 같아야 한다
function resumes(snaps: Snap[], states: { old: Record<string, string>; fresh: Record<string, string> }): string[] {
  return snaps.map(({ step, restore }) => {
    restore()
    const name = now()
    same(files(), name === ".foreman" ? states.fresh : states.old, step)
    assert.deepEqual([folderState(repo).kind, existsSync(join(repo, name, FOLDER_RECORD)), status()], ["use", false, ""], step)
    return `${step} → ${name}`
  })
}

test("옮기는 모든 지점에서 죽어도 다음 명령이 이름을 바꾸기 전이면 돌려놓고, 바꾼 뒤면 끝낸다. 파일은 앞뒤가 같다", () => {
  put(".foreman/config.json", '{"a":1}\n')
  track(".foreman/config.json")
  const old = { ...named(".orch"), ".foreman/config.json": '{"a":1}\n' }
  const snaps = snapshots(() => done(move()))
  const ends = resumes(snaps, { old, fresh: { ...MOVED(), ".foreman/config.json": '{"a":1}\n' } })
  const renamed = snaps.findIndex(({ step }) => step.endsWith("이름 바꾸기"))
  assert.ok(renamed > 3)
  assert.deepEqual(
    ends.map((line) => line.endsWith(".foreman")),
    snaps.map((_, n) => n >= renamed),
    ends.join("\n"),
  )
  // 끝낸 결과는 상주 루프가 알릴 수 있게 남는다
  snaps[renamed].restore()
  now()
  assert.deepEqual([readFolderResult(repo, ".foreman")?.outcome, readFolderResult(repo, ".foreman")?.notified], ["moved", false])
})

test("되돌리는 모든 지점에서 죽어도 다음 명령이 시작 전이면 그대로 두고, 시작했으면 끝까지 되돌린다", () => {
  put(".foreman/config.json", '{"a":1}\n')
  track(".foreman/config.json")
  done(move())
  put(".foreman/specs/b.md", "옮긴 뒤\n")
  const fresh = files()
  const old = { ...named(".orch"), ".orch/specs/b.md": "옮긴 뒤\n", ".foreman/config.json": '{"a":1}\n' }
  const snaps = snapshots(() => done(move("old")))
  const ends = resumes(snaps, { old, fresh })
  assert.deepEqual(
    ends.map((line) => line.endsWith(".orch")),
    snaps.map((_, n) => n >= 1),
    ends.join("\n"),
  )
  assert.equal(folderHeld(repo, ".orch"), true)
})

test("죽은 이동을 끝내다 다시 죽어도 그다음 명령이 끝낸다", () => {
  const first = snapshots(() => done(move()))
  for (const { step, restore } of first) {
    restore()
    for (const again of snapshots(() => now())) {
      again.restore()
      const name = now()
      same(files(), name === ".foreman" ? MOVED() : named(".orch"), `${step} / ${again.step}`)
    }
  }
})

test("옮기던 프로세스가 살아 있으면 이어 하지 않고 기다리다 이유를 낸다", () => {
  const [snap] = snapshots(() => done(move()))
  snap.restore()
  writeFileSync(join(repo, ".orch/store-gate/mover.lock/owner"), `${process.pid} ${Math.round(performance.timeOrigin)}-x`)
  assert.throws(() => inGit(() => workFolder(repo, 30)), StateUnavailable)
  assert.equal(existsSync(join(repo, ".orch", FOLDER_RECORD)), true)
})

test("권한이 없어 끝내지 못하면 고칠 경로와 되돌리는 명령을 알리고, 권한을 고치면 다음 명령이 끝낸다", { skip: process.getuid?.() === 0 }, () => {
  try {
    withMoveProbe(
      (step) => {
        if (step === "이름 바꾸기") chmodSync(repo, 0o555)
      },
      () => assert.throws(() => move(), /\.orch 에 쓸 권한이 없다.*orch paths folder revert/),
    )
    assert.throws(() => now(), StateUnavailable)
  } finally {
    chmodSync(repo, 0o755)
  }
  assert.equal(now(), ".foreman")
  same(files(), MOVED())
})

test("이름을 바꿀 권한이 없으면 원래대로 돌려놓고, 되돌리기도 새 위치를 그대로 쓴다", { skip: process.getuid?.() === 0 }, () => {
  const locked = (to: "new" | "old") => {
    chmodSync(repo, 0o555)
    try {
      return move(to)
    } finally {
      chmodSync(repo, 0o755)
    }
  }
  assert.match((locked("new") as { reason: string }).reason, /원래대로 돌려놓았다/)
  same(files(), named(".orch"))
  done(move())
  assert.match((locked("old") as { reason: string }).reason, /그대로 두었다/)
  assert.equal(now(), ".foreman")
  same(files(), MOVED())
})

test("치운 기록이 있는데 되돌리지 못하고 물러나면, 이유에 치운 자리를 함께 적는다", () => {
  done(move())
  const answer = withMoveProbe(
    (step) => {
      if (step === "표지 파일 지우기") put(".orch/board.json", '{"items":["옛 버전"]}')
      if (step === "늦게 생긴 폴더") throw new Error("멈췄다")
    },
    () => move("old"),
  )
  assert.equal(answer.kind, "deferred")
  assert.match((answer as { reason: string }).reason, /멈췄다.*\.foreman\/store-gate\/late-\d+/)
})

test("옛 버전의 폴더를 치우지도 못하고 물러나면, 치웠다고 알리지 않고 그 파일을 그 자리에 둔다", { skip: process.getuid?.() === 0 }, () => {
  done(move())
  try {
    const answer = withMoveProbe(
      (step) => {
        if (step !== "표지 파일 지우기") return
        put(".orch/board.json", '{"items":["옛 버전"]}')
        chmodSync(repo, 0o555)
      },
      () => move("old"),
    )
    assert.equal(answer.kind, "deferred")
    assert.doesNotMatch((answer as { reason: string }).reason, /late-/)
  } finally {
    chmodSync(repo, 0o755)
  }
  assert.equal(read(".orch/board.json"), '{"items":["옛 버전"]}')
})

// ---- 옛 버전이 옛 자리에 쓰는 경우 ----

const LATE = /^store-gate\/late-\d+(-\d+)?$/

test("이름을 바꾼 직후 옛 버전이 .orch 를 다시 만들어도 지우지 않고 따로 두고, 그 자리를 결과에 적는다", () => {
  let result: FolderResult | null = null
  const snaps = snapshots(
    () => (result = done(move())),
    (step) => {
      if (step === "이름 바꾸기") put(".orch/state/launched-workers/ctx_9.json", '{"worktree":"/w/9"}')
    },
  )
  assert.equal(result!.late.length, 1)
  assert.match(result!.late[0], LATE)
  assert.equal(read(`.foreman/${result!.late[0]}/state/launched-workers/ctx_9.json`), '{"worktree":"/w/9"}')
  // 그 뒤 어느 지점에서 죽어도 옛 버전의 기록이 남는다
  for (const { step, restore } of snaps.slice(snaps.findIndex((one) => one.step.endsWith("이름 바꾸기")))) {
    restore()
    now()
    const last = readFolderResult(repo, ".foreman")!
    assert.equal(last.late.length, 1, step)
    assert.equal(read(`.foreman/${last.late[0]}/state/launched-workers/ctx_9.json`), '{"worktree":"/w/9"}', step)
    assert.equal(read(".orch"), FOLDER_MARKER_TEXT, step)
  }
})

test("되돌리다 표지를 지운 사이 옛 버전이 .orch 에 써도 기록을 따로 두고 끝까지 되돌린다", () => {
  done(move())
  let wrote = false
  const result = withMoveProbe(
    (step) => {
      if (step !== "표지 파일 지우기" || wrote) return
      wrote = true
      put(".orch/board.json", '{"items":["옛 버전"]}')
    },
    () => done(move("old")),
  )
  assert.match(result.late[0], LATE)
  assert.equal(read(`.orch/${result.late[0]}/board.json`), '{"items":["옛 버전"]}')
  assert.equal(read(".orch/board.json"), DATA["board.json"])
})

test("멈춘 사이 옛 브랜치를 꺼내 .orch 에 추적 파일이 있으면 그 파일은 두고 옛 버전이 쓴 파일만 따로 둔다", () => {
  const snaps = snapshots(() => done(move()))
  snaps.find(({ step }) => step.endsWith("이름 바꾸기"))!.restore()
  put(".orch/config.json", "추적\n")
  put(".orch/state/loop.json", "옛 버전\n")
  track(".orch/config.json")
  assert.equal(now(), ".foreman")
  const { late } = readFolderResult(repo, ".foreman")!
  assert.deepEqual([read(".orch/config.json"), existsSync(join(repo, ".orch/state")), read(`.foreman/${late[0]}/state/loop.json`), status()], ["추적\n", true, "옛 버전\n", ""])
})

// ---- 겹친 읽기와 쓰기 ----

test("보드를 고치려는 사이 폴더가 옮겨져도 새 위치에서 읽고 한 번만 쓴다", () => {
  const old = join(repo, ".orch/board.json")
  done(move())
  const wrote = inGit(() => transact(old, () => [{ kind: "set", id: "a", status: "wait", fields: { title: "일" } }]))
  assert.equal(wrote.ok, true, JSON.stringify(wrote))
  assert.match(read(".foreman/board.json"), /"a"/)
  assert.equal(read(".orch"), FOLDER_MARKER_TEXT)
})

test("보드를 고치는 동안에는 이름이 바뀌지 않고, 안에서 연 상태 구간이 서로 기다리지 않는다", () => {
  const answer = inGit(() =>
    withFolderFile(join(repo, ".orch/board.json"), (file) => {
      const tried = moveFolder(repo, { to: "new", waitMs: 30 })
      saveText(stateFile(repo, "loop.json"), "안에서 씀\n")
      writeFileSync(file, "{}")
      return tried
    }),
  )
  assert.equal(answer.kind, "deferred")
  assert.deepEqual([read(".orch/state/loop.json"), read(".orch/board.json")], ["안에서 씀\n", "{}"])
  assert.deepEqual(
    readdirSync(join(repo, ".orch/store-gate")).filter((name) => /^\d+-/.test(name)),
    [],
    "사용 표시가 남지 않는다",
  )
})

test("작업 폴더가 없는 저장소와 작업 폴더 밖의 파일은 표시를 만들지 않는다", () => {
  rmSync(join(repo, ".orch"), { recursive: true })
  const seen = inGit(() => [withFolderFile(join(repo, ".orch/board.json"), (file) => file), withFolderFile(join(repo, "a.txt"), (file) => file)])
  assert.deepEqual(seen, [join(repo, ".orch/board.json"), join(repo, "a.txt")])
  assert.equal(existsSync(join(repo, ".orch")), false)
})

test("상태 파일의 손잡이는 만든 뒤 폴더가 옮겨지고 되돌려져도 지금 자리를 읽고 쓴다", () => {
  const file = inGit(() => stateFile(repo, "loop.json"))
  done(move())
  inGit(() => saveText(file, "새 위치\n"))
  assert.equal(read(".foreman/state/loop.json"), "새 위치\n")
  done(move("old"))
  assert.equal(
    inGit(() => savedText(file)),
    "새 위치\n",
  )
  assert.equal(
    inGit(() => readState(repo, (state) => state.layout)),
    "old",
  )
})

// ---- 보류와 맡긴 일 ----

test("보류와 맡긴 일을 적고 지우며, 맡긴 일은 끝나면 없어진다", () => {
  assert.equal(setFolderHold(repo, ".orch", true), true)
  assert.equal(setFolderAsk(repo, ".orch", { action: "try", at: "2026-12-28T00:00:00Z", reason: null }), true)
  assert.deepEqual([folderHeld(repo, ".orch"), readFolderAsk(repo, ".orch")?.action], [true, "try"])
  setFolderHold(repo, ".orch", false)
  done(move())
  assert.deepEqual([folderHeld(repo, ".foreman"), readFolderAsk(repo, ".foreman")], [false, null])
  assert.equal(setFolderHold(repo, ".orch", true), false, "옮긴 뒤 옛 이름으로는 적지 않는다")
  assert.equal(read(".orch"), FOLDER_MARKER_TEXT)
})

// ---- 워크트리 ----

test("워크트리에서는 worker-specs 와 scratch 만 옮기고, 추적할 새 파일과 양쪽에 있는 폴더는 남긴다", () => {
  const tree = join(dirname(repo), "tree")
  linkedWorktree(repo, tree)
  const at = (rel: string, text: string) => {
    mkdirSync(dirname(join(tree, rel)), { recursive: true })
    writeFileSync(join(tree, rel), text)
  }
  at(".orch/worker-specs/x/spec.md", "지시서")
  at(".orch/scratch/log.txt", "로그")
  at(".orch/config.json", "추적 파일")
  assert.deepEqual([partsLeft(tree, ".foreman"), moveParts(tree, ".foreman"), partsLeft(tree, ".foreman")], [true, true, false])
  const list = () =>
    readdirSync(tree, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== ".git")
      .map((entry) => relative(tree, join(entry.parentPath, entry.name)))
      .sort()
  assert.deepEqual(list(), [".foreman/scratch/log.txt", ".foreman/worker-specs/x/spec.md", ".orch/config.json"])
  // 되돌린 저장소에서는 반대로 옮긴다. 새 이름에 만든 추적할 파일은 옮기지 않는다
  at(".foreman/overlay.md", "새 추적 파일")
  at(".orch/scratch/other.txt", "이미 있다")
  assert.equal(moveParts(tree, ".orch"), true)
  assert.deepEqual(list(), [".foreman/overlay.md", ".foreman/scratch/log.txt", ".orch/config.json", ".orch/scratch/other.txt", ".orch/worker-specs/x/spec.md"])
})

test("워크트리를 옮기는 동안 진행 기록이 다른 명령을 막고, 조건이 어긋나면 옮기지 않고, 도중에 죽어도 다음 명령이 푼다", () => {
  done(move())
  const tree = join(dirname(repo), "tree")
  mkdirSync(join(tree, ".orch/scratch"), { recursive: true })
  writeFileSync(join(tree, ".orch/scratch/a"), "a")
  const run = (recheck: () => string | null) => inGit(() => movePartsHeld(repo, ".foreman", [tree], recheck))
  assert.deepEqual(
    run(() => "띄우는 중이다"),
    { reason: "띄우는 중이다" },
  )
  assert.equal(existsSync(join(tree, ".orch/scratch/a")), true)
  const snaps = snapshots(() => {
    assert.deepEqual(
      run(() => (folderState(repo).kind === "moving" ? null : "진행 기록이 없다")),
      { moved: [tree] },
    )
  })
  assert.deepEqual([existsSync(join(tree, ".foreman/scratch/a")), existsSync(join(tree, ".orch"))], [true, false])
  for (const { step, restore } of snaps) {
    restore()
    assert.equal(now(), ".foreman", step)
    assert.equal(existsSync(join(repo, ".foreman", FOLDER_RECORD)), false, step)
  }
})

test("기존 워크트리에 띄우기 전에 그 워크트리를 먼저 옮기되, 지시서가 그 안에 있으면 그대로 둔다", () => {
  const top = join(tempDir("folder-move-launch-"), "tree")
  assert.equal(git.run(["worktree", "add", "-b", "feat/launch", top], { cwd: repo }).code, 0)
  const spec = join(top, ".orch/worker-specs/a.md")
  mkdirSync(dirname(spec), { recursive: true })
  writeFileSync(spec, "지시서\n")
  const before = (from: string) => inGit(() => movePartsBeforeLaunch(top, from))
  before(join(repo, ".orch/specs/a.md"))
  assert.equal(existsSync(spec), true, "옮기지 않은 저장소의 워크트리는 그대로다")
  done(move())
  before(spec)
  assert.equal(existsSync(spec), true)
  before(join(repo, ".foreman/specs/a.md"))
  assert.deepEqual([existsSync(spec), readFileSync(join(top, ".foreman/worker-specs/a.md"), "utf8")], [false, "지시서\n"])
})
