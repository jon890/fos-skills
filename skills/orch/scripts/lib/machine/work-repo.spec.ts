// 회사 저장소 판정이 한 구간 안에서 읽은 원격을 다시 쓰는 규칙을 가짜 git 으로 본다. 판정의 답은 work-mode.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { remoteAnswer } from "../../../tests/helpers/ssh-answer.ts"
import { withRun, type RunResult } from "../proc.ts"
import { repoKind, withDirectReads, withRepoReads, workRepoBlock } from "./work-repo.ts"

const OWN = "https://github.com/octo/app.git"
const COMPANY = "https://git.example.com/team/app.git"
const settings = { hosts: ["git.example.com"], paths: [] as string[] }
const answer = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

let root: string
let saved: NodeJS.ProcessEnv
let repo: string
// 워크트리마다의 origin. null 이면 읽지 못한다. 적지 않은 워크트리는 OWN 이다
let urls: Record<string, string | null>
// 워크트리마다의 git 설정 전체. 적지 않으면 `git config --list` 가 실패한다. 배열이면 부를 때마다 앞에서 하나씩 낸다
let configs: Record<string, string | (string | undefined)[]>
// `ssh -G` 의 답. null 이면 풀지 못한다
let sshHost: string | null
let asked: string[]
// `git remote` 로 이 워크트리를 읽기 바로 앞에 할 일
let before: (dir: string) => void

beforeEach(() => {
  saved = { ...process.env }
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-repo-")))
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
  process.env.GIT_CEILING_DIRECTORIES = root
  writeFileSync(join(root, "machine.json"), JSON.stringify({ work: { hosts: settings.hosts } }))
  repo = join(root, "app")
  mkdirSync(join(repo, ".git"), { recursive: true })
  urls = {}
  configs = {}
  sshHost = "github.com"
  asked = []
  before = () => {}
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true })
})

const tree = (name: string): string => {
  const dir = join(root, name)
  linkedWorktree(repo, dir)
  return dir
}

const run = <T>(action: () => T): T =>
  withRun((argv, opts) => {
    if (argv[0] === "ssh") return (asked.push("ssh"), sshHost === null ? answer("", 255) : answer(`hostname ${sshHost}\n`))
    const dir = argv[2]
    if (argv.includes("remote")) {
      if (!argv.includes("get-url")) {
        before(dir)
        asked.push(`remote ${dir.slice(root.length + 1)}`)
      }
      const url = dir in urls ? urls[dir] : OWN
      return url === null ? answer("", 128) : remoteAnswer(argv, { origin: url })
    }
    if (argv.includes("core.sshCommand")) return (asked.push("sshCommand"), answer("", 1))
    if (argv.includes("--list")) {
      const config = configs[dir]
      const text = typeof config === "string" ? config : config?.shift()
      return text === undefined ? answer("", 128) : answer(text)
    }
    return repoGit(() => answer("", 1))(argv, opts)
  }, action)

// 앞서 센 것을 돌려주고 비운다
const reads = (): string[] => asked.splice(0)
const kind = (at = repo) => repoKind(at, settings)

test("한 구간에서 같은 저장소는 한 번만 읽는다. 어느 워크트리에서 부르든, 두 물음을 섞어도 같다", () => {
  const linked = tree("w1")
  urls = { [repo]: "git@code:octo/app.git", [linked]: "git@code:octo/app.git" }
  run(() =>
    withRepoReads(() => {
      assert.deepEqual([kind(), workRepoBlock(repo), kind(linked), workRepoBlock(linked), kind()], ["personal", null, "personal", null, "personal"])
    }),
  )
  assert.deepEqual(reads().sort(), ["remote app", "remote w1", "ssh", "sshCommand", "sshCommand"])
})

test("기다린 뒤에도 같은 구간이면 다시 읽지 않고, 구간 안에서 새로 만든 워크트리만 더 읽는다", async () => {
  await run(() =>
    withRepoReads(async () => {
      kind()
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(kind(), "personal")
      assert.deepEqual(reads(), ["remote app"])
      urls[tree("w1")] = COMPANY
      assert.equal(kind(), "work")
      assert.deepEqual(reads(), ["remote w1"])
    }),
  )
})

test("구간이 끝나고 원격이 바뀌면 새 답이 나온다. 구간을 열지 않은 프로세스는 부를 때마다 읽는다", () => {
  run(() => {
    const tick = () => withRepoReads(() => [kind(), workRepoBlock(repo)?.work, kind()])
    assert.deepEqual(tick(), ["personal", undefined, "personal"])
    urls[repo] = COMPANY
    assert.deepEqual(tick(), ["work", true, "work"])
    urls[repo] = OWN
    assert.equal(kind(), "personal")
    urls[repo] = COMPANY
    assert.equal(kind(), "work")
    // 다른 명령을 같은 프로세스에서 부른 것처럼 안에서 다시 연 구간은 바깥이 읽은 것을 쓰지 않는다
    withRepoReads(() => {
      kind()
      urls[repo] = OWN
      assert.deepEqual([kind(), withRepoReads(() => kind())], ["work", "personal"])
    })
  })
})

test("읽지 못한 답은 같은 구간에서도 다음에 다시 읽는다. 읽은 워크트리는 다시 읽지 않는다", () => {
  const linked = tree("w1")
  urls[linked] = null
  run(() =>
    withRepoReads(() => {
      assert.deepEqual([kind(), workRepoBlock(repo)?.settled], ["unknown", undefined])
      assert.deepEqual(reads(), ["remote app", "remote w1", "remote w1"])
      urls[linked] = COMPANY
      assert.deepEqual([kind(), workRepoBlock(repo)?.work], ["work", true])
      assert.deepEqual(reads(), ["remote w1"])
    }),
  )
})

test("풀지 못한 ssh 별칭은 한 판정 안에서만 다시 쓰고, 다음 판정이 다시 푼다", () => {
  urls[repo] = "git@code:octo/app.git"
  sshHost = null
  run(() =>
    withRepoReads(() => {
      assert.equal(kind(), "unknown")
      assert.deepEqual(reads(), ["remote app", "ssh"], "받는 주소와 올리는 주소가 같은 별칭이다")
      sshHost = "git.example.com"
      assert.deepEqual([kind(), kind()], ["work", "work"])
      assert.deepEqual(reads(), ["ssh"])
    }),
  )
})

test("보내기 직전의 확인은 같은 구간에서도 바뀐 원격을 보고, 그 뒤의 판정도 새 답을 쓴다", () => {
  run(() =>
    withRepoReads(() => {
      assert.equal(workRepoBlock(repo), null)
      urls[repo] = COMPANY
      assert.equal(workRepoBlock(repo), null, "버리기 전에는 읽은 답이다")
      assert.deepEqual([withDirectReads(() => workRepoBlock(repo))?.work, kind()], [true, "work"])
    }),
  )
})

const entry = (scope: string, file: string, text: string) => `${scope}\0file:${file}\0${text}\0`
const common = (at = repo) => entry("global", "/etc/gitconfig", "user.name\nme") + entry("local", join(at, ".git/config"), `remote.origin.url\n${OWN}`)

test("git 설정 전체가 같은 연결 워크트리는 하나만 읽고, 설정이 다르거나 저장소를 찾지 못한 워크트리는 따로 읽는다", () => {
  const [w1, w2, codex1, codex2, branch, blank, broken, other, including, including2] = ["w1", "w2", "codex1", "codex2", "branch", "blank", "broken", "other", "including", "including2"].map(tree)
  const own = (dir: string) => common() + entry("worktree", join(repo, ".git/worktrees", dir, "config.worktree"), "core.sshcommand\nssh -i key")
  configs = {
    [w1]: common(),
    [w2]: common(),
    // 자리는 다르지만 내용이 같은 config.worktree 다
    [codex1]: own("codex1"),
    [codex2]: own("codex2"),
    // includeIf 로 원격이 하나 바뀐 워크트리
    [branch]: common() + entry("local", "/etc/work.inc", `remote.origin.url\n${COMPANY}`),
    // git 은 저장소를 찾지 못해도 전역 설정만 내고 성공한다. 공용 설정이 빈 저장소와 구분되지 않는다
    [blank]: entry("global", "/etc/gitconfig", "user.name\nme"),
    [broken]: entry("global", "/etc/gitconfig", "user.name\nme"),
    // 워크트리가 있던 자리에 다른 저장소를 받았다
    [other]: common(join(root, "elsewhere")),
    // 그 저장소가 주 checkout 의 설정을 include 한다. 자기 설정 파일은 상대 경로로 나온다
    [including]: entry("local", ".git/config", "include.path\n../app/.git/config") + common(),
    [including2]: entry("local", ".git/config", "include.path\n../app/.git/config") + common(),
  }
  assert.equal(
    run(() => kind()),
    "personal",
  )
  const alone = ["remote app", "remote blank", "remote branch", "remote broken", "remote codex1", "remote including", "remote including2", "remote other", "remote w1"]
  assert.deepEqual(reads().sort(), alone)
  for (const dir of [branch, broken, other, including2]) {
    urls = { [dir]: COMPANY }
    assert.equal(
      run(() => kind()),
      "work",
      dir,
    )
    urls = { [dir]: null }
    assert.equal(
      run(() => kind()),
      "unknown",
      dir,
    )
  }
  // 읽지 못한 답은 설정이 같은 다른 워크트리에도 쓰지 않는다
  reads()
  urls = { [w1]: null }
  assert.equal(
    run(() => kind()),
    "unknown",
  )
  assert.deepEqual(reads().sort(), [...alone, "remote w2"])
})

test("보내기 직전의 확인은 설정이 같은 워크트리도 하나씩 읽는다. 나누어 읽은 답은 그 뒤에도 쓰지 않는다", () => {
  const [w1, w2] = ["w1", "w2"].map(tree)
  configs = { [repo]: entry("local", ".git/config", `remote.origin.url\n${OWN}`), [w1]: common(), [w2]: common() }
  run(() =>
    withRepoReads(() => {
      assert.equal(kind(), "personal")
      assert.deepEqual(reads(), ["remote app", "remote w1"])
      // 설정의 글은 그대로인데 이 워크트리의 답만 다르다
      urls[w2] = COMPANY
      assert.equal(workRepoBlock(repo), null)
      assert.equal(withDirectReads(() => workRepoBlock(repo))?.work, true)
      assert.deepEqual(reads(), ["remote app", "remote w1", "remote w2"])
      assert.equal(kind(), "work")
      assert.deepEqual(reads(), [])
    }),
  )
})

// 읽는 사이 w2 가 includeIf 로 회사 원격이 생기는 브랜치로 옮겼다. 원격은 옮기기 전에 읽어 개인 주소다
for (const [name, listings] of [
  ["연결 워크트리의 설정이 회사 원격으로 바뀌면", (text) => [text, text + entry("local", "/etc/work.inc", `remote.origin.url\n${COMPANY}`)]],
  ["뒤의 설정을 읽지 못하면", (text) => [text, undefined]],
  ["앞의 설정을 읽지 못했으면", (text) => [undefined, text]],
] as [string, (text: string) => (string | undefined)[]][])
  test(`원격을 읽는 사이 ${name} 읽지 못한 것으로 보고 보내지 않는다. 다음 판정은 새로 읽는다`, () => {
    const [w1, w2] = ["w1", "w2"].map(tree)
    const own = entry("local", ".git/config", `remote.origin.url\n${OWN}`)
    const changed = [repo, w1, w2]
    for (const dir of changed) {
      const moved = () => {
        configs = { [repo]: own, [w1]: common(), [w2]: common(), [dir]: listings(dir === repo ? own : common()) }
      }
      run(() => {
        moved()
        assert.deepEqual(
          withDirectReads(() => workRepoBlock(repo)),
          { reason: "개인 저장소라고 확인하지 못해 클라우드로 보내지 않는다(워크트리마다 git 원격이 모두 github.com 여야 한다)" },
          `보내기 직전 ${dir}`,
        )
        // 틱 안의 판정. w2 는 w1 의 답을 쓰고, 주 checkout 은 비교하지 않는다
        if (dir !== w1) return
        moved()
        withRepoReads(() => {
          reads()
          assert.equal(kind(), "unknown")
          assert.deepEqual(reads(), ["remote app", "remote w1", "remote w2"], "바뀐 답을 다른 워크트리에 쓰지 않는다")
          configs[w1] = common()
          assert.equal(kind(), "personal")
          assert.deepEqual(reads(), [], "설정이 다시 같아져 w2 의 답을 쓴다")
        })
      })
    }
    configs = { [repo]: own, [w1]: common(), [w2]: common() }
    assert.equal(
      run(() => withDirectReads(() => workRepoBlock(repo))),
      null,
      "설정이 그대로면 보낸다",
    )
    configs[w2] = []
    assert.ok(
      run(() => withDirectReads(() => workRepoBlock(repo))),
      "앞뒤를 모두 읽지 못해도 보내지 않는다",
    )
  })

test("보내기 직전에는 모든 워크트리를 읽은 뒤 목록과 설정을 다시 본다. 바뀌었으면 보내지 않고 기억하지 않으며, 그대로면 보낸다", () => {
  const [w1, w2] = ["w1", "w2"].map(tree)
  const own = entry("local", ".git/config", `remote.origin.url\n${OWN}`)
  const company = common() + entry("local", "/etc/work.inc", `remote.origin.url\n${COMPANY}`)
  const same = { [repo]: own, [w1]: common(), [w2]: common() }
  const changes: [string, () => void, boolean][] = [
    ["그대로다", () => {}, true],
    ["앞에서 읽은 w1 이 회사 원격이 생기는 브랜치로 옮겼다", () => ((urls = { [w1]: COMPANY }), (configs = { ...same, [w1]: company })), false],
    ["앞에서 읽은 w1 의 설정을 읽지 못한다", () => (configs = { ...same, [w1]: [] }), false],
    ["워크트리가 새로 생겼다", () => (urls[tree("w3")] = COMPANY), false],
  ]
  for (const [name, change, sent] of changes) {
    urls = {}
    configs = { ...same }
    before = (dir) => {
      if (dir !== w2) return
      before = () => {}
      change()
    }
    run(() =>
      withRepoReads(() => {
        const block = withDirectReads(() => workRepoBlock(repo))
        assert.equal(block === null, sent, name)
        assert.equal(block?.settled, undefined, `${name}: 다음 틱이 다시 본다`)
        reads()
        kind()
        assert.equal(reads().includes("remote app"), !sent, `${name}: 바뀌었으면 이 판정이 읽은 것을 기억하지 않는다`)
      }),
    )
  }
})

test("회사 브랜치의 워크트리가 원격을 읽는 동안만 개인 브랜치였다가 돌아와도 보내지 않는다", () => {
  const [w1, w2] = ["w1", "w2"].map(tree)
  const company = common() + entry("local", "/etc/work.inc", `remote.origin.url\n${COMPANY}`)
  configs = { [repo]: entry("local", ".git/config", `remote.origin.url\n${OWN}`), [w1]: company, [w2]: common() }
  // w1 의 원격은 개인 주소로 읽히고, w2 를 읽을 때는 이미 회사 브랜치로 돌아와 있다
  before = (dir) => {
    if (dir === w1) configs[w1] = common()
    if (dir === w2) configs[w1] = company
  }
  assert.ok(run(() => withDirectReads(() => workRepoBlock(repo))))
})

test("설정에 UTF-8 이 아닌 바이트가 있으면 서로 다른 설정이 같아 보이므로 워크트리마다 읽는다", () => {
  const [w1, w2] = ["w1", "w2"].map(tree)
  const text = common() + entry("local", "/etc/a.inc", "url.https://git.example.com/.insteadof\n\uFFFD")
  configs = { [w1]: text, [w2]: text }
  urls = { [w2]: COMPANY }
  assert.equal(
    run(() => kind()),
    "work",
  )
  assert.deepEqual(reads().sort(), ["remote app", "remote w1", "remote w2"])
})

test("함께 쓰는 답의 core.sshCommand 는 비교한 설정의 마지막 값이고, 호스트를 바꿀 수 있는 명령이면 보내지 않는다", () => {
  const trees = ["w1", "w2"].map(tree)
  urls = Object.fromEntries([repo, ...trees].map((dir) => [dir, "git@github.com:octo/app.git"]))
  const own = (dir: string, commands: string[]) => common() + commands.map((text) => entry("worktree", join(dir, "config.worktree"), `core.sshcommand${text}`)).join("")
  const blocked = (...commands: string[]) => {
    configs = Object.fromEntries(trees.map((dir) => [dir, own(dir, commands)]))
    const block = run(() => workRepoBlock(repo))
    // 주 checkout 만 따로 묻는다. 연결 워크트리의 값은 이미 읽은 글에 있다
    assert.deepEqual(
      reads().filter((one) => one === "sshCommand"),
      ["sshCommand"],
    )
    return block !== null
  }
  assert.equal(blocked(), false)
  assert.equal(blocked("\nssh -i key"), false)
  assert.equal(blocked("\nssh -F other"), true)
  assert.equal(blocked("\nssh -F other", "\nssh -i key"), false)
  assert.equal(blocked("\nssh -i key", "\nssh -F other"), true)
  assert.equal(blocked("\nssh -i key", ""), true, "값 없이 키만 적으면 빈 명령이다")
})
