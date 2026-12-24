// orch knowledge add, list, set 명령(knowledge/knowledge-candidates.ts)이 후보 하나를 파일 하나로 적고, 같은 후보를 합치고,
// 비밀값과 설정 밖 층을 막고, 상태 전이를 지키는지 본다(스펙 REQ1~REQ5, REQ12). 임시 저장소의 .orch 를 쓴다.
// 프로세스를 띄우지 않는다. main 을 in-process.ts 의 inProcess 로 부르고, 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다
// (저장소는 `.git` 폴더 하나, 워크트리는 linkedWorktree). 두 실행이 잠금을 두고 다투는 것은 modules/file-lock.ts 와 운영체제가 맡아 여기서 보지 않는다.
// 진입점(bin/orch.ts)이 `orch knowledge <동작>` 을 이 스크립트로 푸는지 함수로 본다.
// moved, harvest 가 from-workers/knowledge 지식 파일의 옮김을 적고 옮기지 않은 파일을 내는지도 본다(지식 거두기 스펙 REQ6).

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { linkedWorktree, repoRunner, repoTop } from "../../tests/helpers/repo-git.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { main } from "./knowledge-candidates.ts"
import { splitNext } from "../lib/help/next.ts"
import { PublicGit } from "../../tests/helpers/public-git.ts"
import { dropRepeatSlug } from "../core/knowledge.ts"
import { docPath, renderDoc } from "../core/knowledge-public.ts"
import { parse as parseFeedback } from "../lib/records/feedback.ts"
import type { InProcessOptions } from "../../tests/helpers/in-process.ts"

let sandbox: string
let repo: string
let dir: string

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "knowledge-candidates-")))
  repo = join(sandbox, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  dir = join(repo, ".orch", "knowledge")
})
afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

const noMatch = { code: 1, stdout: "", stderr: "", timedOut: false }
const knowledgeRunner: InProcessOptions["runner"] = (argv, opts, refuse) => (argv[0] === "git" && argv[3] === "grep" ? noMatch : repoRunner(argv, opts, refuse))

async function run(args: string[], at = repo, runner = knowledgeRunner) {
  // 보드 기본 위치도 같은 저장소로 답해 사용자의 홈 보드를 건드리지 않게 한다
  const done = await inProcess(
    () =>
      withGitTop(
        (cwd) => repoTop(cwd) ?? "",
        () => main([...args, "--repo", at]),
      ),
    { cwd: sandbox, env: { ORCH_DIR: undefined, CLAUDE_CONFIG_DIR: join(sandbox, "claude"), CODEX_HOME: join(sandbox, "codex") }, runner },
  )
  return { code: done.code, stdout: done.stdout, stderr: done.stderr }
}

async function add(layer: string, topic: string, fact: string, ...more: string[]) {
  return await run(["add", "--criteria-checked", "--layer", layer, "--topic", topic, "--fact", fact, ...more])
}

function files(): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .sort()
  } catch {
    return []
  }
}

function read(name: string): string {
  return readFileSync(join(dir, name), "utf8")
}

function idOf(stdout: string): string {
  const m = /^KNOWLEDGE-(?:ADDED|MERGED) (\S+) /m.exec(stdout)
  assert.ok(m, stdout)
  return m[1]
}

function feedbackFiles(): string[] {
  try {
    return readdirSync(join(repo, ".orch", "feedback"))
      .filter((name) => name.endsWith(".md"))
      .sort()
  } catch {
    return []
  }
}

// `다음:` 을 뗀 판정 부분
const heads = (text: string) =>
  text
    .split("\n")
    .map((line) => splitNext(line).head)
    .join("\n")

describe("적기", () => {
  test("후보 하나를 적으면 지식 후보 자리에 파일 하나가 생기고 출처가 있으면 후보다", async () => {
    const r = await add("team", "배포 서버 DNS 변경", "운영 담당에게 요청해야 바뀐다", "--source", "변경 요청 메일 2026-12-01")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^KNOWLEDGE-ADDED \d{4}-\d{2}-\d{2}-[0-9a-f]{8} 후보\n$/)
    assert.deepEqual(files(), [`${idOf(r.stdout)}.md`])
    const text = read(files()[0])
    assert.match(text, /^종류: 새 사실$/m)
    assert.match(text, /^층: team$/m)
    assert.match(text, /^상태: 후보$/m)
    assert.match(text, /^- \d{4}-\d{2}-\d{2} 운영 담당에게 요청해야 바뀐다 \| 출처: 변경 요청 메일 2026-12-01 \| 적은 곳: 코디네이터$/m)
  })

  test("저장소와 설치 스킬 문서에 같은 사실이 있으면 경로를 경고하고 후보를 저장한다", async () => {
    const fact = "배포는 담당자가 직접 확인한다"
    const plugins = join(sandbox, "claude/plugins")
    const claudeBundle = join(plugins, "cache/market/plugin/1")
    mkdirSync(plugins, { recursive: true })
    writeFileSync(join(plugins, "installed_plugins.json"), JSON.stringify({ plugins: { "plugin@market": [{ installPath: claudeBundle }] } }))
    const paths = new Map([
      [repo, "docs/배포 절차.md"],
      [claudeBundle, "skills/release/SKILL.md"],
      [join(sandbox, "codex/plugins/cache"), "market/plugin/2/export-only-skills/release/references/배포.md"],
    ])
    const seen: string[] = []
    const runner: InProcessOptions["runner"] = (argv, opts, refuse) => {
      if (argv[0] !== "git" || argv[3] !== "grep") return repoRunner(argv, opts, refuse)
      const dir = argv[2]
      const match = paths.get(dir)
      assert.ok(match, dir)
      assert.ok(argv.includes("-F"))
      assert.equal(argv[argv.indexOf("-e") + 1], fact)
      assert.equal(argv.includes("--no-index"), dir !== repo)
      assert.equal(argv.includes(":(glob)**/export-only-skills/**/*.md"), dir !== repo)
      assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 1000)
      seen.push(dir)
      return { ...noMatch, code: 0, stdout: `${match}\0` }
    }
    const r = await run(["add", "--criteria-checked", "--layer", "team", "--topic", "배포 확인", "--fact", fact, "--source", "변경 요청 메일"], repo, runner)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(seen, [...paths.keys()])
    assert.deepEqual(
      r.stderr
        .trimEnd()
        .split("\n")
        .map((line) => splitNext(line).head),
      [...paths].map(([dir, file]) => `KNOWLEDGE-DOCUMENT-MATCH ${JSON.stringify(join(dir, file))}`),
    )
    assert.match(read(`${idOf(r.stdout)}.md`), /배포는 담당자가 직접 확인한다/)
  })

  test("문서 검색에 실패하거나 시간이 지나면 후보를 그대로 저장한다", async () => {
    const runner: InProcessOptions["runner"] = (argv, opts, refuse) => (argv[0] === "git" && argv[3] === "grep" ? { ...noMatch, code: 124, timedOut: true } : repoRunner(argv, opts, refuse))
    const r = await run(["add", "--criteria-checked", "--layer", "team", "--topic", "배포 확인", "--fact", "확인 절차", "--source", "변경 요청 메일"], repo, runner)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr, "")
    assert.equal(files()[0], `${idOf(r.stdout)}.md`)
  })

  test("출처가 비면 보류로 저장한다", async () => {
    const r = await add("team", "주제", "사실")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /KNOWLEDGE-ADDED \S+ 보류/)
    assert.match(read(files()[0]), /출처: 없음/)
  })

  test("층, 주제, 사실 가운데 하나가 비면 저장하지 않고 그 칸을 알린다", async () => {
    for (const [args, name] of [
      [["--topic", "t", "--fact", "f"], "층"],
      [["--layer", "team", "--topic", " ", "--fact", "f"], "주제"],
      [["--layer", "team", "--topic", "t", "--fact", ""], "사실"],
    ] as const) {
      const r = await run(["add", ...args])
      assert.equal(r.code, 2, r.stderr)
      assert.match(r.stdout, new RegExp(`^KNOWLEDGE-MISSING ${name}\\. 다음: `, "m"))
    }
    assert.deepEqual(files(), [])
  })

  test("줄바꿈이나 사실 줄 구분자가 든 입력은 사용법 오류다", async () => {
    assert.equal((await add("team", "주제", "첫 줄\n둘째 줄")).code, 2)
    assert.equal((await add("team", "주제", "사실", "--source", "a | b")).code, 2)
    assert.deepEqual(files(), [])
  })

  test("주제나 메모에 유니코드 줄 구분 문자가 들면 사용법 오류로 거절해 읽지 못하는 후보를 만들지 않는다", async () => {
    const id = idOf((await add("team", "배포 절차", "운영 담당에게 요청한다", "--source", "담당 답")).stdout)
    for (const mark of ["\u2028", "\u2029"]) {
      assert.equal((await add("team", `배포${mark}순서`, "운영 담당에게 요청한다")).code, 2)
      assert.equal((await run(["set", "--id", id, "--status", "뺌", "--note", `이미${mark}있다`])).code, 2)
    }
    assert.deepEqual(files(), [`${id}.md`])
    assert.match((await run(["list"])).stdout, /\t후보\t배포 절차$/m)
  })

  test("출처에 없음이라고 적으면 출처가 빈 것과 같이 보류로 저장한다", async () => {
    const r = await add("team", "배포 절차", "운영 담당에게 요청한다", "--source", "없음")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^KNOWLEDGE-ADDED \S+ 보류/m)
    const merged = await add("team", "배포 절차", "요청은 하루 전에 한다", "--source", " 없음 ")
    assert.match(merged.stdout, /^KNOWLEDGE-MERGED \S+ 보류/m)
  })

  test("비밀값이나 이메일이 든 칸은 저장하지 않고 칸과 꼴만 알린다", async () => {
    const token = `ghp_${"Z".repeat(36)}`
    const r = await add("team", "주제", `배포 토큰은 ${token} 이다`)
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^KNOWLEDGE-SECRET 사실 github-token\. 다음: /m)
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(token))
    const mail = await add("team", "주제", "사실", "--source", "ops@example.com 의 답")
    assert.equal(mail.code, 1)
    assert.match(mail.stdout, /^KNOWLEDGE-SECRET 출처 email\. 다음: /m)
    assert.doesNotMatch(mail.stdout + mail.stderr, /ops@example\.com/)
    assert.deepEqual(files(), [])
  })
})

describe("적는 기준", () => {
  test("두 조건을 확인했다는 표시가 없으면 저장하지 않고 두 조건을 보여 준 뒤 종료 코드 2로 끝난다", async () => {
    const r = await run(["add", "--layer", "team", "--topic", "배포 서버 DNS 변경", "--fact", "운영 담당에게 요청해야 바뀐다", "--source", "변경 요청 메일"])
    assert.equal(r.code, 2)
    assert.match(r.stdout, /^KNOWLEDGE-UNCHECKED\. 다음: /m)
    assert.match(r.stderr, /몇 달 뒤에도 맞는다/)
    assert.match(r.stderr, /소스코드, 설정, 저장소 문서, 그 서비스의 위키로 알 수 없다/)
    assert.deepEqual(files(), [])
  })

  test("몇 달 뒤에도 맞는 절차를 확인 표시와 함께 적으면 후보로 저장한다", async () => {
    const r = await add("team", "배포 서버 DNS 변경", "운영 담당에게 요청해야 바뀐다", "--source", "변경 요청 메일")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^KNOWLEDGE-ADDED \S+ 후보$/m)
    assert.equal(files().length, 1)
  })

  test("사실이 날짜나 조사에서, 실측으로 시작하면 저장하지 않는다", async () => {
    const cases = [
      ["12/17 읽기 조사에서 조회가 거절됐다", "날짜"],
      ["2026-12-17 조회가 거절됐다", "날짜"],
      ["조사에서 조회가 거절됐다", "조사에서"],
      ["실측 조회가 거절됐다", "실측"],
    ] as const
    for (const [fact, reason] of cases) {
      const r = await add("team", "조회 결과", fact, "--source", "사용자 확인")
      assert.equal(r.code, 1, fact)
      assert.match(r.stdout, new RegExp(`^KNOWLEDGE-REFUSED ${reason}\\. 다음: `, "m"), fact)
    }
    assert.deepEqual(files(), [])
  })

  test("사실 중간에 날짜나 실측이 있어도 그 말로 시작하지 않으면 저장한다", async () => {
    const r = await add("team", "배포 확인", "운영 담당 확인은 2026-12-17 절차와 같고 실측 수치는 적지 않는다", "--source", "변경 요청 메일")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /KNOWLEDGE-ADDED/)
    assert.equal(files().length, 1)
  })
})

describe("기준 밖 의심", () => {
  test("사용법 안내가 핵심 사실만 적고 설정, 도구 사용법, 일회성 조치는 적지 않는다고 알린다", async () => {
    const r = await run(["add", "--layer", "team", "--topic", "배포", "--fact", "운영 담당에게 요청한다"])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /핵심 사실만 적는다/)
    assert.match(r.stderr, /한 번의 장애 대응이나 일회성 조치는 적지 않는다/)
  })

  test("출처가 실측이고 주제가 설정이나 명령이면 저장하되 표준 오류에 KNOWLEDGE-SUSPECT 설정명령을 낸다", async () => {
    const r = await add("team", "로컬 개발 설정 값", "개발 환경은 포트 8080 을 쓴다", "--source", "실측 2026-12-18")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^KNOWLEDGE-ADDED \S+ 후보$/m)
    assert.match(r.stderr, /^KNOWLEDGE-SUSPECT 설정명령$/m)
    assert.equal(files().length, 1)
  })

  test("주제가 설정이어도 출처가 실측이 아니면 경고하지 않는다", async () => {
    const r = await add("team", "배포 설정 변경 요청", "운영 담당에게 요청해야 바뀐다", "--source", "변경 요청 메일")
    assert.equal(r.code, 0, r.stderr)
    assert.doesNotMatch(r.stderr, /KNOWLEDGE-SUSPECT/)
  })

  test("사실이 오류 코드나 HTTP 상태 코드이면 저장하되 KNOWLEDGE-SUSPECT 오류코드를 낸다", async () => {
    for (const fact of ["호출하면 403 오류가 난다", "HTTP 429 응답이 오면 한도 초과다", "오류 코드 E1021 은 인증 만료다"]) {
      const r = await add("team", `도구 호출 ${fact.length}`, fact, "--source", "담당자 확인 2026-12-17")
      assert.equal(r.code, 0, r.stderr)
      assert.match(r.stderr, /^KNOWLEDGE-SUSPECT 오류코드$/m, fact)
    }
    assert.equal(files().length, 3)
  })

  test("숫자가 들어 있어도 오류 낱말이 없거나 상태 코드 꼴이 아니면 경고하지 않는다", async () => {
    const r = await add("team", "배포 승인", "배포 건수가 500건을 넘으면 운영 담당 승인이 필요하다", "--source", "변경 요청 메일")
    assert.equal(r.code, 0, r.stderr)
    assert.doesNotMatch(r.stderr, /KNOWLEDGE-SUSPECT/)
  })
})

describe("층 설정", () => {
  test("설정에 대상 층이 있으면 그 가운데 하나만 저장한다", async () => {
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge: { layers: ["org", "team"] } }))
    const bad = await add("personal", "주제", "사실", "--source", "s")
    assert.equal(bad.code, 1)
    assert.match(bad.stdout, /^KNOWLEDGE-LAYER personal org,team\. 다음: /m)
    assert.deepEqual(files(), [])
    assert.equal((await add("team", "주제", "사실", "--source", "s")).code, 0)
  })

  test("설정이 없는 저장소에서는 층 값을 보지 않고 세 명령이 오류 없이 돈다", async () => {
    const r = await add("아무 층", "주제", "사실", "--source", "s")
    assert.equal(r.code, 0, r.stderr)
    const id = idOf(r.stdout)
    const list = await run(["list"])
    assert.equal(list.code, 0, list.stderr)
    assert.equal(list.stdout, `${id}\t새 사실\t아무 층\t후보\t주제\n`)
    const set = await run(["set", "--id", id, "--status", "뺌", "--note", "사용자가 뺐다"])
    assert.equal(set.code, 0, set.stderr)
    assert.equal(set.stdout, `KNOWLEDGE-SET ${id} 뺌: 사용자가 뺐다\n`)
  })
})

describe("같은 주제 합치기", () => {
  test("빈칸, 대소문자 차이만 다른 같은 층의 주제는 새 파일 없이 사실 줄을 더한다", async () => {
    const first = await add("team", "배포 서버 DNS", "첫 사실", "--source", "s1")
    const second = await add("team", " 배포  서버 dns", "둘째 사실", "--source", "s2")
    assert.equal(second.code, 0, second.stderr)
    assert.match(second.stdout, new RegExp(`^KNOWLEDGE-MERGED ${idOf(first.stdout)} 후보$`, "m"))
    assert.equal(files().length, 1)
    assert.match(read(files()[0]), /첫 사실.*\n.*둘째 사실/)
  })

  test("한글 정규화가 다른 같은 주제도 합친다", async () => {
    await add("team", "배포 절차", "첫", "--source", "s")
    await add("team", "배포 절차".normalize("NFD"), "둘", "--source", "s")
    assert.equal(files().length, 1)
  })

  test("보류 후보에 출처가 있는 사실이 더해지면 후보가 된다", async () => {
    const first = await add("team", "주제", "출처 없음")
    assert.match(first.stdout, /보류/)
    assert.match((await add("team", "주제", "또 출처 없음")).stdout, /KNOWLEDGE-MERGED \S+ 보류/)
    assert.match((await add("team", "주제", "출처 있음", "--source", "회의록 링크")).stdout, /KNOWLEDGE-MERGED \S+ 후보/)
    assert.match(read(files()[0]), /^상태: 후보$/m)
  })

  test("같은 주제의 새 사실과 저장소 문서 사실은 다른 후보로 남는다", async () => {
    await add("team", "주제", "맥락 저장소로 갈 사실", "--source", "s")
    const doc = await add("team", "주제", "이 저장소 문서가 원본인 사실", "--source", "s", "--repo-doc", "docs/guide.md")
    assert.match(doc.stdout, /KNOWLEDGE-ADDED/)
    assert.equal(files().length, 2)
    const docFile = `${idOf(doc.stdout)}.md`
    assert.match(read(docFile), /^종류: 저장소 문서$/m)
    assert.match(read(docFile), /^원본 문서: docs\/guide\.md$/m)
  })

  test("뺀 후보와 같은 주제는 다시 적지 않고 뺀 이유를 알린다", async () => {
    const id = idOf((await add("team", "주제", "사실", "--source", "s")).stdout)
    await run(["set", "--id", id, "--status", "뺌", "--note", "이미 문서에 있다"])
    const again = await add("team", "주제", "뒤에 온 사실", "--source", "s")
    assert.equal(again.code, 1)
    assert.equal(heads(again.stdout), `KNOWLEDGE-DROPPED ${id} 이미 문서에 있다\n`)
    assert.doesNotMatch(read(`${id}.md`), /뒤에 온 사실/)
  })

  test("보낸 주제와 넘긴 주제에 새 사실이 오면 새 후보를 만들고 이전 칸에 앞 후보를 적는다", async () => {
    const id = idOf((await add("team", "주제", "사실", "--source", "s")).stdout)
    // 보내기는 다음 PR 의 명령이라 파일을 직접 보냄으로 바꾼다
    writeFileSync(join(dir, `${id}.md`), read(`${id}.md`).replace("상태: 후보", "상태: 보냄: R7 2026-12-12"))
    const next = await add("team", "주제", "보낸 뒤 알게 된 사실", "--source", "s")
    assert.equal(next.code, 0, next.stderr)
    const nextId = idOf(next.stdout)
    assert.equal(nextId, `${id}-2`)
    assert.match(read(`${nextId}.md`), new RegExp(`^이전: ${id}$`, "m"))
    assert.doesNotMatch(read(`${id}.md`), /보낸 뒤/)
    assert.equal((await run(["set", "--id", id, "--status", "넘김", "--note", "https://example.invalid/pr/3"])).code, 0)
    const third = await add("team", "주제", "넘긴 뒤 사실", "--source", "s")
    assert.match(third.stdout, new RegExp(`KNOWLEDGE-MERGED ${nextId} `))
  })
})

describe("적는 자리", () => {
  test("워크트리에서 적은 후보와 주 checkout 에서 적은 후보가 같은 폴더에 같은 꼴로 남고 적은 곳만 다르다", async () => {
    const tree = join(sandbox, "wt-feature")
    linkedWorktree(repo, tree)
    const fromWorker = await run(["add", "--criteria-checked", "--layer", "team", "--topic", "워크트리 주제", "--fact", "worker 가 적었다", "--source", "s"], tree)
    assert.equal(fromWorker.code, 0, fromWorker.stderr)
    const fromMain = await add("team", "주 checkout 주제", "코디네이터가 적었다", "--source", "s")
    assert.equal(fromMain.code, 0, fromMain.stderr)
    assert.equal(files().length, 2)
    const worker = read(`${idOf(fromWorker.stdout)}.md`)
    const main = read(`${idOf(fromMain.stdout)}.md`)
    assert.match(worker, /적은 곳: worker wt-feature$/m)
    assert.match(main, /적은 곳: 코디네이터$/m)
    const heads = (text: string) =>
      text
        .split("\n")
        .filter((line) => /^[^-][^:]*:/.test(line))
        .map((line) => line.split(":")[0])
    assert.deepEqual(heads(worker), heads(main))
  })
})

describe("상태 바꾸기", () => {
  test("표에 없는 전이는 하지 않는다", async () => {
    const id = idOf((await add("team", "주제", "사실", "--source", "s")).stdout)
    const r = await run(["set", "--id", id, "--status", "넘김", "--note", "pr"])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /바꿀 수 없다/)
    assert.equal((await run(["set", "--id", "none", "--status", "뺌", "--note", "x"])).code, 1)
    assert.equal((await run(["set", "--id", id, "--status", "후보", "--note", "x"])).code, 2)
  })

  test("list --open 은 보류, 후보, 보냄만 낸다", async () => {
    const a = idOf((await add("team", "가", "사실")).stdout)
    const b = idOf((await add("team", "나", "사실", "--source", "s")).stdout)
    await run(["set", "--id", b, "--status", "뺌", "--note", "x"])
    const r = await run(["list", "--open"])
    assert.equal(r.stdout, `${a}\t새 사실\tteam\t보류\t가\n`)
  })

  test("같은 이유로 두 번째 빼면 스킬 개선 후보가 하나 생기고 세 번째는 다시 만들지 않는다", async () => {
    const reason = "Dooray CLI 한계"
    const firstId = idOf((await add("team", "가", "사실", "--source", "s")).stdout)
    const first = await run(["set", "--id", firstId, "--status", "뺌", "--note", reason])
    assert.equal(first.code, 0, first.stderr)
    assert.equal(first.stdout, `KNOWLEDGE-SET ${firstId} 뺌: ${reason}\n`)
    assert.equal(first.stderr, "")
    assert.deepEqual(feedbackFiles(), [])

    const secondNote = "  Dooray   cli 한계 ".normalize("NFD")
    const secondId = idOf((await add("team", "나", "사실", "--source", "s")).stdout)
    const second = await run(["set", "--id", secondId, "--status", "뺌", "--note", secondNote])
    const slug = dropRepeatSlug(reason)
    assert.equal(second.code, 0, second.stderr)
    assert.equal(second.stdout, `KNOWLEDGE-SET ${secondId} 뺌: ${secondNote.trim()}\n`)
    assert.equal(second.stderr, `KNOWLEDGE-CRITERIA ${slug}\n`)
    assert.deepEqual(feedbackFiles(), [`${slug}.md`])
    const parsed = parseFeedback(readFileSync(join(repo, ".orch", "feedback", `${slug}.md`), "utf8"), "", slug)
    assert.equal(parsed?.values["상태"], "후보")
    assert.equal(parsed?.values["대상"], "core 스킬")
    assert.match(parsed?.values["문제"] ?? "", new RegExp(firstId))
    assert.match(parsed?.values["문제"] ?? "", new RegExp(secondId))

    const thirdId = idOf((await add("team", "다", "사실", "--source", "s")).stdout)
    const third = await run(["set", "--id", thirdId, "--status", "뺌", "--note", reason])
    assert.equal(third.code, 0, third.stderr)
    assert.equal(third.stdout, `KNOWLEDGE-SET ${thirdId} 뺌: ${reason}\n`)
    assert.equal(third.stderr, "")
    assert.deepEqual(feedbackFiles(), [`${slug}.md`])
  })

  test("이유가 다르면 스킬 개선 후보를 만들지 않는다", async () => {
    const a = idOf((await add("team", "가", "사실", "--source", "s")).stdout)
    const b = idOf((await add("team", "나", "사실", "--source", "s")).stdout)
    assert.equal((await run(["set", "--id", a, "--status", "뺌", "--note", "문서에 있다"])).stderr, "")
    const other = await run(["set", "--id", b, "--status", "뺌", "--note", "도구 문서에 둔다"])
    assert.equal(other.code, 0, other.stderr)
    assert.equal(other.stderr, "")
    assert.deepEqual(feedbackFiles(), [])
  })

  test("넘김을 같은 메모로 두 번 해도 스킬 개선 후보를 만들지 않는다", async () => {
    const a = idOf((await add("team", "가", "사실", "--source", "s", "--repo-doc", "docs/a.md")).stdout)
    const b = idOf((await add("team", "나", "사실", "--source", "s", "--repo-doc", "docs/b.md")).stdout)
    const note = "https://example.invalid/pr/1"
    assert.equal((await run(["set", "--id", a, "--status", "넘김", "--note", note])).code, 0)
    const second = await run(["set", "--id", b, "--status", "넘김", "--note", note])
    assert.equal(second.code, 0, second.stderr)
    assert.equal(second.stderr, "")
    assert.deepEqual(feedbackFiles(), [])
  })
})

describe("고침 후보 적기", () => {
  test("--fix 로 적으면 종류가 기존 쪽 고침이고 고칠 쪽 칸에 쪽 경로가 남는다", async () => {
    const done = await add("team", "빌드 서버 접속 절차", "접속 담당이 바뀌었다", "--source", "공지 링크", "--fix", "team/build-access.md")
    assert.equal(done.code, 0, done.stderr)
    const text = read(`${idOf(done.stdout)}.md`)
    assert.match(text, /^종류: 기존 쪽 고침$/m)
    assert.match(text, /^고칠 쪽: team\/build-access\.md$/m)
    assert.match(text, /^상태: 후보$/m)
  })

  test("같은 쪽의 고침은 합치고, 같은 주제라도 고칠 쪽이 다르면 다른 후보로 남는다", async () => {
    await add("team", "접속 절차", "첫 사실", "--source", "s", "--fix", "team/a.md")
    assert.match((await add("team", "접속 절차", "둘째 사실", "--source", "s", "--fix", "team/a.md")).stdout, /KNOWLEDGE-MERGED/)
    assert.match((await add("team", "접속 절차", "다른 쪽 사실", "--source", "s", "--fix", "team/b.md")).stdout, /KNOWLEDGE-ADDED/)
    assert.match((await add("team", "접속 절차", "새 사실", "--source", "s")).stdout, /KNOWLEDGE-ADDED/)
    assert.equal(files().length, 3)
  })

  test("--fix 와 --repo-doc 을 함께 주거나 --fix 가 비면 사용법 오류이고 저장하지 않는다", async () => {
    assert.equal((await add("team", "주제", "사실", "--fix", "team/a.md", "--repo-doc", "docs/a.md")).code, 2)
    assert.equal((await add("team", "주제", "사실", "--fix", " ")).code, 2)
    assert.equal(files().length, 0)
  })

  test("고칠 쪽 경로에 비밀값 꼴이 있으면 저장하지 않고 칸 이름만 알린다", async () => {
    const done = await add("team", "주제", "사실", "--fix", "team/owner@example.com.md")
    assert.equal(done.code, 1)
    assert.match(done.stdout, /^KNOWLEDGE-SECRET 고칠 쪽 /m)
    assert.doesNotMatch(done.stdout + done.stderr, /owner@example\.com/)
    assert.equal(files().length, 0)
  })
})

describe("진입점", () => {
  test("orch knowledge add, list, set, harvest, moved 를 이 스크립트에 같은 인자로 넘긴다", async () => {
    const routed = (r: Awaited<ReturnType<typeof throughEntry>>) => {
      assert.equal(r.code, 0, r.stderr)
      return r.started.map((s) => [s.script, s.args])
    }
    const script = "knowledge/knowledge-candidates.ts"
    assert.deepEqual(routed(await throughEntry((start) => orch(["knowledge", "add", "--criteria-checked", "--layer", "team", "--topic", "주제", "--fact", "사실"], start), repo)), [
      [script, ["add", "--criteria-checked", "--layer", "team", "--topic", "주제", "--fact", "사실"]],
    ])
    assert.deepEqual(routed(await throughEntry((start) => orch(["knowledge", "list", "--open"], start), repo)), [[script, ["list", "--open"]]])
    assert.deepEqual(routed(await throughEntry((start) => orch(["knowledge", "harvest"], start), repo)), [[script, ["harvest"]]])
    assert.deepEqual(routed(await throughEntry((start) => orch(["knowledge", "moved", "--file", "a.md", "--none", "이유"], start), repo)), [[script, ["moved", "--file", "a.md", "--none", "이유"]]])
    assert.deepEqual(routed(await throughEntry((start) => orch(["knowledge", "set", "--id", "x", "--status", "뺌", "--note", "n"], start), repo)), [
      [script, ["set", "--id", "x", "--status", "뺌", "--note", "n"]],
    ])
  })
})

describe("지식 파일 거두기", () => {
  const filesDir = () => join(repo, ".orch", "from-workers", "knowledge")
  const note = (name: string, text: string) => {
    mkdirSync(filesDir(), { recursive: true })
    writeFileSync(join(filesDir(), name), text)
  }

  test("harvest 가 옮기지 않은 파일을 내고, moved 로 표시하면 다음 harvest 에서 빠진다", async () => {
    note("deploy.md", "배포 절차")
    note("dns.md", "DNS 절차")
    const id = (await add("team", "배포 절차", "운영 담당에게 요청한다", "--source", "실측 2026-12-14")).stdout.trim().split(" ")[1]
    const found = await run(["harvest"])
    assert.deepEqual({ ...found, stdout: heads(found.stdout) }, { code: 0, stdout: `KNOWLEDGE-FILE ${join(filesDir(), "deploy.md")}\nKNOWLEDGE-FILE ${join(filesDir(), "dns.md")}\n`, stderr: "" })
    const moved = await run(["moved", "--file", join(filesDir(), "deploy.md"), "--id", id])
    assert.equal(moved.code, 0, moved.stderr)
    assert.match(moved.stdout, /^KNOWLEDGE-MOVED deploy\.md [0-9a-f]{8}\n$/)
    const none = await run(["moved", "--file", join(filesDir(), "dns.md"), "--none", "이미 맥락 문서에 있다"])
    assert.equal(none.code, 0, none.stderr)
    assert.deepEqual(await run(["harvest"]), { code: 0, stdout: "", stderr: "" })
  })

  test("없는 후보 id 와 폴더 밖 파일은 1, 빠진 --file 이나 --id 와 --none 을 함께 주면 2 다", async () => {
    note("a.md", "메모")
    const missing = await run(["moved", "--file", join(filesDir(), "a.md"), "--id", "2026-12-14-zzzzzzzz"])
    assert.equal(missing.code, 1)
    assert.match(missing.stdout, /^KNOWLEDGE-MOVE-REFUSED 없는 후보 id 다/)
    writeFileSync(join(repo, "outside.md"), "밖")
    assert.equal((await run(["moved", "--file", join(repo, "outside.md"), "--none", "이유"])).code, 1)
    assert.equal((await run(["moved", "--none", "이유"])).code, 2)
    assert.equal((await run(["moved", "--file", join(filesDir(), "a.md"), "--id", "x", "--none", "이유"])).code, 2)
    assert.equal((await run(["moved", "--file", join(filesDir(), "a.md")])).code, 2)
  })

  test("옮김 기록이 깨졌으면 harvest 가 KNOWLEDGE-FILE-ERROR 와 1 로 끝난다", async () => {
    note("a.md", "메모")
    mkdirSync(join(repo, ".orch", "state"), { recursive: true })
    writeFileSync(join(repo, ".orch", "state", "knowledge-harvest.json"), "{깨짐")
    const got = await run(["harvest"])
    assert.equal(got.code, 1)
    assert.match(got.stdout, /^KNOWLEDGE-FILE-ERROR /)
  })
})

describe("공개 지식 검색과 원고 확인", () => {
  const publicRunner =
    (git: PublicGit): InProcessOptions["runner"] =>
    (argv, opts) =>
      git.runner(argv, opts)
  function remote(git: PublicGit, files: Record<string, string>): string {
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge: { public_remote: "https://github.com/jon890/fos-skills.git" } }))
    const commit = git.commit(Object.fromEntries(Object.entries(files).map(([p, text]) => [p, git.doc(text)])))
    git.remote.main = commit
    return commit
  }
  const doc = renderDoc({
    topic: "Codex 리뷰 설정",
    verified: "2026-12-16",
    context: ["리뷰 설정은 저장소 Settings 의 Code review 메뉴에 있다"],
    evidence: ["https://example.com/docs/review 공식 문서"],
  })

  test("search 는 기본 브랜치 고정 커밋의 공개 문서 경로, 확인 날짜, 근거, 다시 읽는 방법을 낸다", async () => {
    const git = new PublicGit()
    const commit = remote(git, { [docPath("codex-리뷰-설정")]: doc, "README.md": "# r" })
    const r = await run(["search", "--topic", "codex 리뷰"], repo, publicRunner(git))
    assert.equal(r.code, 0, r.stderr)
    const lines = r.stdout.trim().split("\n")
    assert.equal(lines[0], `KNOWLEDGE-PUBLIC-HIT ${docPath("codex-리뷰-설정")} 확인 2026-12-16 커밋 ${commit.slice(0, 12)} 주제 Codex 리뷰 설정`)
    assert.equal(lines[1], "  근거 https://example.com/docs/review 공식 문서")
    assert.match(lines[2], new RegExp(`^  읽기 git --git-dir .+cache\\.git show ${commit}:docs/knowledge/public/codex-리뷰-설정\\.md$`))
  })

  test("search 는 맞는 문서가 없으면 NONE 과 0, 원격 조회 실패는 FAIL 과 1, 설정이 없으면 설정 안내와 0 으로 나눈다", async () => {
    const git = new PublicGit()
    const commit = remote(git, { [docPath("codex-리뷰-설정")]: doc })
    const none = await run(["search", "--topic", "배포 알림"], repo, publicRunner(git))
    assert.deepEqual([none.code, none.stdout.trim()], [0, `KNOWLEDGE-PUBLIC-NONE 배포 알림 커밋 ${commit.slice(0, 12)}`])
    git.fail.add("ls-remote")
    const failed = await run(["search", "--topic", "배포 알림"], repo, publicRunner(git))
    assert.equal(failed.code, 1)
    assert.match(failed.stdout, /^KNOWLEDGE-PUBLIC-FAIL 원격 조회 실패/)
    writeFileSync(join(repo, ".orch", "config.json"), "{}")
    const unset = await run(["search", "--topic", "배포 알림"], repo, publicRunner(git))
    assert.deepEqual([unset.code, unset.stdout.trim()], [0, "KNOWLEDGE-NO-CONFIG orch config set knowledge.public_remote <fos-skills 원격 주소>"])
  })

  test("확인 날짜가 없는 공개 문서는 날짜 모름으로 낸다", async () => {
    const git = new PublicGit()
    remote(git, { [docPath("codex-리뷰-설정")]: doc.replace("마지막 확인: 2026-12-16", "마지막 확인: 모름") })
    const r = await run(["search", "--topic", "Codex 리뷰 설정"], repo, publicRunner(git))
    assert.match(r.stdout, /^KNOWLEDGE-PUBLIC-HIT docs\/knowledge\/public\/codex-리뷰-설정\.md 확인 날짜 모름 /)
  })

  test("public 의 제외 이유와 확인 근거에 유니코드 줄 구분 문자가 들면 사용법 오류로 거절한다", async () => {
    for (const mark of ["\u2028", "\u2029"]) {
      assert.equal((await run(["public", "--bundle", "b", "--exclude", "id", "--reason", `이미${mark}있다`])).code, 2)
      assert.equal((await run(["public", "--bundle", "b", "--version", "1", "--confirm", `공식${mark}문서`])).code, 2)
    }
  })

  test("public 은 확인한 원고 버전 없이 확인을 받지 않고, 없는 묶음이면 1 로 거절한다", async () => {
    assert.equal((await run(["public", "--bundle", "ab12cd34", "--confirm", "공식 문서를 열어 확인했다"])).code, 2)
    assert.equal((await run(["public", "--bundle", "ab12cd34", "--confirm", "x", "--exclude", "a", "--version", "1"])).code, 2)
    const r = await run(["public", "--bundle", "ab12cd34", "--version", "1", "--confirm", "공식 문서를 열어 확인했다"])
    assert.deepEqual([r.code, heads(r.stdout).trim()], [1, "KNOWLEDGE-PUBLIC-REFUSED 묶음 ab12cd34 이 없다"])
  })
})
