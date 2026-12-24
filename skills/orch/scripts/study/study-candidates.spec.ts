// study-candidates.ts 가 후보마다 파일 하나를 만들고 머리 칸만 고치며, 상태 전이와 옛 표 옮기기를 지키는지 본다. 임시 폴더(git 밖)를 저장소로 준다.
// 프로세스를 띄우지 않는다. main 을 in-process.ts 의 inProcess 로 부르고, 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다
// (워크트리는 `.git` 폴더와 linkedWorktree). 진입점(bin/orch.ts)이 `orch study <동작>` 을 이 스크립트로 푸는지 함수로 본다.

import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, mock, test } from "node:test"
import { fileURLToPath } from "node:url"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { linkedWorktree, repoRunner, repoTop } from "../../tests/helpers/repo-git.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { localDate, parse, parseLegacy, sameTopic, statusOf, validSlug } from "../lib/records/study.ts"
import { main } from "./study-candidates.ts"

// ai-analysis 의 .orch/study/candidates.md 를 2026-11-01 에 복사한 것이다. 원본은 고치지 않는다
const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/study/candidates.md", import.meta.url))

let repo: string
let dir: string
let trash: string

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "study-candidates-")))
  dir = join(repo, ".orch", "study")
  trash = join(repo, "trash")
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

async function runAt(cwd: string, ...args: string[]) {
  // 보드 기본 위치도 같은 저장소로 답해 사용자의 홈 보드를 건드리지 않게 한다
  const done = await inProcess(
    () =>
      withGitTop(
        (dir) => repoTop(dir) ?? "",
        () => main(args),
      ),
    { cwd, env: { ORCH_DIR: undefined }, runner: repoRunner },
  )
  return { code: done.code, stdout: done.stdout, stderr: done.stderr }
}

async function run(...args: string[]) {
  return await runAt(repo, ...args, "--repo", repo)
}

async function addOne(slug: string, topic: string, ...more: string[]) {
  return await run("add", "--slug", slug, "--topic", topic, "--question", "q", "--origin", "o", ...more)
}

function seed(name: string, text: string): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, text)
  return file
}

const today = localDate()

// 다른 실행이 후보 폴더의 잠금을 쥔 상태를 만든다. 이쪽이 기다리면 그 실행의 쓰기(work)를 하고 잠금을 푼다.
// 잠금을 보지 않는 코드는 기다리지 않고 먼저 쓰므로, 그때는 이쪽이 끝난 뒤에도 waited 가 false 다
async function whileLocked<T>(work: () => void, action: () => Promise<T>): Promise<{ result: T; waited: boolean }> {
  mkdirSync(dir, { recursive: true })
  const lock = join(dir, ".lock")
  writeFileSync(lock, "다른 실행")
  let waited = false
  const wait = mock.method(Atomics, "wait", () => {
    if (!waited) {
      work()
      rmSync(lock)
    }
    waited = true
    return "timed-out"
  })
  try {
    return { result: await action(), waited }
  } finally {
    wait.mock.restore()
    rmSync(lock, { force: true })
  }
}

const saved = (topic: string, status = "후보") => `---\n주제: ${topic}\n질문: 먼저 적은 질문\n생긴 곳: o\n참고:\n상태: ${status}\n적은 날: ${today}\n---\n`

describe("파일 읽기", () => {
  test("상태 칸의 첫머리 낱말이 상태다", async () => {
    assert.equal(statusOf("후보"), "후보")
    assert.equal(statusOf("리뷰함: 다시 나온다"), "리뷰함")
    assert.equal(statusOf("글 씀: study/a.md"), "글 씀")
    assert.equal(statusOf("뺌 (이미 있다)"), "뺌")
    assert.equal(statusOf("후보군"), null)
    assert.equal(statusOf(""), null)
  })

  test("slug 는 영문 소문자, 숫자, 하이픈이고 주제는 빈칸과 대소문자, 정규화를 무시하고 비교한다", async () => {
    assert.ok(validSlug("minio-object-key-length"))
    assert.ok(validSlug("s3"))
    for (const bad of ["", "A", "a_b", "a--b", "-a", "a-", "한글", "a".repeat(81)]) assert.equal(validSlug(bad), false, bad)
    assert.ok(sameTopic("ShedLock  분산 잠금", " shedlock 분산 잠금"))
    assert.ok(sameTopic("한글".normalize("NFD"), "한글"))
    assert.equal(sameTopic("a", "b"), false)
  })

  test("머리 칸을 읽고 모르는 칸과 본문은 남긴다", async () => {
    const c = parse("---\n주제: a: b\n모르는 칸: x\n상태: 리뷰함: 이유\n---\n\n본문\n", "f", "s")
    assert.ok(c)
    assert.equal(c.values["주제"], "a: b")
    assert.equal(c.status, "리뷰함")
    assert.equal(c.end, 4)
    assert.equal(parse("# 머리 없음\n", "f", "s"), null)
  })

  test("옛 표 파일의 행을 읽고 칸 안의 \\| 를 푼다", async () => {
    const rows = parseLegacy(readFileSync(FIXTURE, "utf8"))
    assert.ok(rows)
    assert.equal(rows.length, 8)
    assert.ok(rows.every((row) => row.cells.length === 5 && row.cells[4] === "후보"))
    assert.deepEqual(parseLegacy("| 주제 | 질문 | 생긴 곳 | 참고 | 상태 |\n| --- | --- | --- | --- | --- |\n| a\\|b | q | o | | 후보 |\n")?.[0].cells, ["a|b", "q", "o", "", "후보"])
    assert.equal(parseLegacy("# 표 없음\n"), null)
  })
})

describe("add", () => {
  test("폴더가 없으면 만들고 상태 후보, 적은 날 오늘로 파일을 만든다. 줄바꿈은 빈칸으로, 메모는 본문이 된다", async () => {
    const r = await run("add", "--slug", "a-b", "--topic", "a|b", "--question", "첫 줄\n둘째 줄", "--origin", "곳", "--memo", "## 메모\n\n- 근거")
    assert.equal(r.code, 0, r.stderr)
    const file = join(dir, "a-b.md")
    assert.equal(r.stdout, `ADDED a-b ${file}\n`)
    assert.equal(readFileSync(file, "utf8"), `---\n주제: a|b\n질문: 첫 줄 둘째 줄\n생긴 곳: 곳\n참고:\n상태: 후보\n적은 날: ${today}\n---\n\n## 메모\n\n- 근거\n`)
    assert.equal((await run("list")).stdout, `a-b\t${today}\t후보\ta|b\n`)
  })

  test("같은 slug 나 같은 주제가 있으면 만들지 않고 1 이다. 뺀 후보도 같은 후보다", async () => {
    await addOne("a", "Topic A")
    let r = await addOne("a", "다른 주제")
    assert.equal(r.code, 1)
    assert.match(r.stderr, /같은 후보가 이미 있다\(후보\): .*a\.md/)
    await run("set", "--slug", "a", "--status", "뺌", "--note", "하루 끝에 뺌")
    r = await addOne("b", " topic  a ")
    assert.equal(r.code, 1)
    assert.match(r.stderr, /같은 후보가 이미 있다\(뺌: 하루 끝에 뺌\)/)
    assert.deepEqual(readdirSync(dir), ["a.md"])
  })

  test("slug 가 없거나 틀렸거나 주제, 질문, 생긴 곳이 없으면 사용법 오류다", async () => {
    assert.equal((await run("add", "--topic", "a", "--question", "q", "--origin", "o")).code, 2)
    assert.equal((await addOne("Bad_Slug", "a")).code, 2)
    const r = await run("add", "--slug", "a", "--topic", "a", "--question", "q")
    assert.equal(r.code, 2)
    assert.match(r.stderr, /--origin 를 준다/)
  })

  test("다른 worker 가 같은 이름을 먼저 저장하는 중이면 기다렸다가 거절하고 먼저 적은 후보를 덮어쓰지 않는다", async () => {
    const file = join(dir, "a.md")
    const { result: r, waited } = await whileLocked(
      () => writeFileSync(file, saved("낙관적 잠금")),
      () => addOne("a", "낙관적 잠금"),
    )
    assert.equal(waited, true, "잠금을 기다리지 않고 저장했다")
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /같은 후보가 이미 있다\(후보\)/)
    assert.equal(readFileSync(file, "utf8"), saved("낙관적 잠금"))
    assert.deepEqual(readdirSync(dir), ["a.md"])
  })

  test("주제나 질문에 유니코드 줄 구분 문자가 들어도 빈칸으로 바꿔 적어 목록에서 사라지지 않는다", async () => {
    for (const [slug, mark] of [
      ["line", "\u2028"],
      ["paragraph", "\u2029"],
    ]) {
      assert.equal((await addOne(slug, `${slug}${mark}잠금`)).code, 0)
      assert.equal((await run("list")).stdout.includes(`${slug}\t${today}\t후보\t${slug} 잠금\n`), true, slug)
      assert.equal((await run("set", "--slug", slug, "--status", "리뷰함", "--note", `다시${mark}본다`)).code, 0)
      assert.equal((await run("list", "--open")).stdout.includes(`${slug}\t${today}\t리뷰함: 다시 본다\t${slug} 잠금\n`), true, slug)
    }
  })

  test("옛 표 파일이 남아 있으면 stderr 에 옮기라고 알리고 계속한다", async () => {
    seed("candidates.md", readFileSync(FIXTURE, "utf8"))
    const r = await addOne("a", "a")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /옛 표 파일이 남아 있다. migrate 로 옮긴다/)
  })
})

describe("set", () => {
  beforeEach(async () => {
    await addOne("a", "a", "--memo", "본문은 그대로 둔다")
    await addOne("b", "b")
  })

  test("후보를 리뷰함으로, 리뷰함을 글 씀으로 바꾸고 본문과 다른 파일은 그대로 둔다", async () => {
    let r = await run("set", "--slug", "a", "--status", "리뷰함", "--note", "다음 일에서\n다시 나온다")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, "SET a 리뷰함: 다음 일에서 다시 나온다\n")
    r = await run("set", "--slug", "a", "--status", "글 씀", "--note", "study/a.md")
    assert.equal(r.code, 0, r.stderr)
    assert.match(readFileSync(join(dir, "a.md"), "utf8"), /\n상태: 글 씀: study\/a\.md\n적은 날: .*\n---\n\n본문은 그대로 둔다\n$/)
    assert.equal((await run("list")).stdout, `a\t${today}\t글 씀: study/a.md\ta\nb\t${today}\t후보\tb\n`)
    assert.equal((await run("list", "--open")).stdout, `b\t${today}\t후보\tb\n`)
  })

  test("후보에서 바로 글 씀으로, 뺌에서 다른 상태로는 바꾸지 않고 1 이다", async () => {
    let r = await run("set", "--slug", "a", "--status", "글 씀", "--note", "x.md")
    assert.equal(r.code, 1)
    assert.match(r.stderr, /후보 에서 글 씀 로 바꿀 수 없다. 바꿀 수 있는 상태: 리뷰함, 뺌/)
    await run("set", "--slug", "b", "--status", "뺌", "--note", "하루 끝에 뺌")
    r = await run("set", "--slug", "b", "--status", "리뷰함", "--note", "x")
    assert.equal(r.code, 1)
    assert.match(r.stderr, /바꿀 수 있는 상태: 없다/)
  })

  test("다른 실행이 후보를 빼는 중이면 기다렸다가 바뀐 상태로 판단해 뺀 후보를 다시 열지 않는다", async () => {
    const file = seed("a.md", saved("낙관적 잠금"))
    const { result: r, waited } = await whileLocked(
      () => writeFileSync(file, saved("낙관적 잠금", "뺌: 이미 안다")),
      () => run("set", "--slug", "a", "--status", "리뷰함", "--note", "공부한다"),
    )
    assert.equal(waited, true, "잠금을 기다리지 않고 저장했다")
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /뺌 에서 리뷰함 로 바꿀 수 없다/)
    assert.match(readFileSync(file, "utf8"), /^상태: 뺌: 이미 안다$/m)
  })

  test("없는 후보는 1, 모르는 상태와 메모 없음은 사용법 오류다", async () => {
    assert.equal((await run("set", "--slug", "zz", "--status", "뺌", "--note", "x")).code, 1)
    assert.equal((await run("set", "--slug", "a", "--status", "후보", "--note", "x")).code, 2)
    assert.equal((await run("set", "--slug", "a", "--status", "뺌")).code, 2)
  })
})

describe("list", () => {
  test("--today 와 --date 는 그날 적은 것만 낸다", async () => {
    await addOne("new", "new")
    seed("old.md", "---\n주제: old\n상태: 후보\n적은 날: 2026-01-02\n---\n")
    seed("README.md", "# 안내\n")
    seed("broken.md", "머리가 없다\n")
    assert.equal((await run("list", "--today")).stdout, `new\t${today}\t후보\tnew\n`)
    assert.equal((await run("list", "--date", "2026-01-02", "--open")).stdout, "old\t2026-01-02\t후보\told\n")
    assert.equal((await run("list", "--today", "--date", "2026-01-02")).code, 2)
    assert.equal((await run("list", "--date", "1/2")).code, 2)
  })

  test("폴더가 없으면 아무것도 내지 않고 0 이다", async () => {
    const r = await run("list")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, "")
  })
})

describe("worker 가 워크트리에서 적을 때", () => {
  test("두 워크트리에서 같은 개념을 적으면 주 checkout 에 하나만 남고, 고를 후보 목록에 함께 나온다", async () => {
    mkdirSync(join(repo, ".git"))
    const wtA = join(repo, "wt-a")
    const wtB = join(repo, "wt-b")
    linkedWorktree(repo, wtA)
    linkedWorktree(repo, wtB)
    const add = async (cwd: string, slug: string, topic: string) => await runAt(cwd, "add", "--slug", slug, "--topic", topic, "--question", "q", "--origin", "o", "--memo", "네 기준 근거")

    let r = await add(wtA, "optimistic-locking", "낙관적 잠금")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `ADDED optimistic-locking ${join(dir, "optimistic-locking.md")}\n`)
    r = await add(wtB, "optimistic-lock", " 낙관적  잠금 ")
    assert.equal(r.code, 1)
    assert.match(r.stderr, /같은 후보가 이미 있다\(후보\): .*optimistic-locking\.md/)
    assert.equal((await add(wtB, "run-once-cluster", "여러 서버에서 한 번만 실행하기")).code, 0)

    assert.equal(existsSync(join(wtA, ".orch")), false)
    assert.equal(existsSync(join(wtB, ".orch")), false)
    const open = `optimistic-locking\t${today}\t후보\t낙관적 잠금\nrun-once-cluster\t${today}\t후보\t여러 서버에서 한 번만 실행하기\n`
    assert.equal((await runAt(repo, "list", "--open")).stdout, open)
  })
})

describe("migrate", () => {
  const SLUGS = ["minio-key-length", "observability-ingest", "clickhouse-memory", "hikaricp-pool-size", "timescale-percentile", "shadow-compare", "run-once-cluster", "expand-contract"]

  function slugArgs(count = SLUGS.length): string[] {
    return SLUGS.slice(0, count).flatMap((slug, i) => ["--slug", `${i + 1}=${slug}`])
  }

  test("줄마다 파일을 만들고 상태는 그대로, 적은 날은 옛 파일의 수정 날짜로 적고 옛 파일을 휴지통으로 옮긴다", async () => {
    const legacy = seed(
      "candidates.md",
      readFileSync(FIXTURE, "utf8")
        .replace("| shadow 비교 배포 | ", "| shadow 비교 배포 \\| 대조 | ")
        .replace(/\| 후보 \|\n\| 여러 서버/, "| 리뷰함: 다시 나온다 |\n| 여러 서버"),
    )
    const mtime = new Date(2026, 10, 1, 12, 0, 0)
    utimesSync(legacy, mtime, mtime)
    const r = await run("migrate", ...slugArgs(), "--trash", trash)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `MIGRATED 8 ${dir}\nTRASHED ${legacy} ${join(trash, "candidates.md")}\n`)
    assert.equal(existsSync(legacy), false)
    assert.equal(readFileSync(join(trash, "candidates.md"), "utf8").includes("| 주제 |"), true)
    assert.equal(readdirSync(dir).length, 8)
    const text = readFileSync(join(dir, "shadow-compare.md"), "utf8")
    assert.match(text, /^---\n주제: shadow 비교 배포 \| 대조\n질문: 새 경로를 옆에서/)
    assert.match(text, /\n상태: 리뷰함: 다시 나온다\n적은 날: 2026-11-01\n---\n$/)
    assert.equal((await run("list", "--open")).stdout.split("\n").filter(Boolean).length, 8)
  })

  test("slug 가 빠진 줄이 있으면 NEED-SLUG 로 알리고 아무 파일도 만들지 않는다", async () => {
    const legacy = seed("candidates.md", readFileSync(FIXTURE, "utf8"))
    const r = await run("migrate", ...slugArgs(6), "--trash", trash)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /^NEED-SLUG 7\t여러 서버에서 한 번만 실행하기\nNEED-SLUG 8\t무중단 배포/)
    assert.deepEqual(readdirSync(dir), ["candidates.md"])
    assert.ok(existsSync(legacy))
  })

  test("같은 후보가 이미 있거나 slug 가 겹치면 아무 파일도 만들지 않고 1 이다", async () => {
    seed("candidates.md", readFileSync(FIXTURE, "utf8"))
    seed("other.md", "---\n주제: ClickHouse 쿼리 메모리 한도\n상태: 후보\n---\n")
    let r = await run("migrate", ...slugArgs(), "--trash", trash)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /3 번과 같은 후보가 이미 있다: .*other\.md/)
    rmSync(join(dir, "other.md"))
    const args = slugArgs()
    args[args.length - 1] = "8=minio-key-length"
    r = await run("migrate", ...args, "--trash", trash)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /8 번이 앞 줄과 slug 나 주제가 겹친다: minio-key-length/)
    assert.deepEqual(readdirSync(dir), ["candidates.md"])
  })

  test("후보를 만든 뒤 옛 파일을 옮기지 못하고 끊겨도 같은 명령을 다시 돌리면 마저 옮긴다", async () => {
    const legacy = seed("candidates.md", readFileSync(FIXTURE, "utf8"))
    const rename = fs.renameSync
    const broken = mock.method(fs, "renameSync", (from: string, to: string) => {
      if (from === legacy) throw Object.assign(new Error("옮기는 중에 끊겼다"), { code: "EIO" })
      rename(from, to)
    })
    syncBuiltinESMExports()
    try {
      const r = await run("migrate", ...slugArgs(), "--trash", trash)
      assert.equal(r.code, 1)
      assert.match(r.stderr, /옮기는 중에 끊겼다/)
    } finally {
      broken.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(readdirSync(dir).length, 9)
    const r = await run("migrate", ...slugArgs(), "--trash", trash)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `MIGRATED 8 ${dir}\nTRASHED ${legacy} ${join(trash, "candidates.md")}\n`)
    assert.equal(readdirSync(dir).length, 8)
  })

  test("끊긴 뒤 내용이 달라진 후보가 있으면 덮어쓰지 않고 1 이다", async () => {
    seed("candidates.md", readFileSync(FIXTURE, "utf8"))
    const file = seed("minio-key-length.md", saved("S3 호환 저장소의 키 구조와 MinIO 의 파일 이름 길이 한도"))
    const r = await run("migrate", ...slugArgs(), "--trash", trash)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /1 번과 같은 후보가 이미 있다/)
    assert.equal(readFileSync(file, "utf8"), saved("S3 호환 저장소의 키 구조와 MinIO 의 파일 이름 길이 한도"))
  })

  test("앞 실행이 만든 파일이 있어도 다른 후보와 주제가 겹치면 옮기지 않고 1 이다", async () => {
    const legacy = seed("candidates.md", readFileSync(FIXTURE, "utf8"))
    assert.equal((await run("migrate", ...slugArgs(), "--trash", trash)).code, 0)
    writeFileSync(legacy, readFileSync(join(trash, "candidates.md")))
    utimesSync(legacy, new Date(), new Date())
    seed("other.md", saved("ClickHouse 쿼리 메모리 한도"))
    const r = await run("migrate", ...slugArgs(), "--trash", trash)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /3 번과 같은 후보가 이미 있다: .*other\.md/)
    assert.equal(existsSync(legacy), true)
  })

  test("휴지통이 다른 볼륨이라 이름을 바꿀 수 없으면 복사한 뒤 옛 파일을 지운다", async () => {
    const legacy = seed("candidates.md", readFileSync(FIXTURE, "utf8"))
    const rename = fs.renameSync
    const crossed = mock.method(fs, "renameSync", (from: string, to: string) => {
      if (from === legacy) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" })
      rename(from, to)
    })
    syncBuiltinESMExports()
    try {
      const r = await run("migrate", ...slugArgs(), "--trash", trash)
      assert.equal(r.code, 0, r.stderr)
    } finally {
      crossed.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(existsSync(legacy), false)
    assert.equal(readFileSync(join(trash, "candidates.md"), "utf8"), readFileSync(FIXTURE, "utf8"))
  })

  test("옛 파일이 없으면 1, 틀린 --slug 는 사용법 오류다", async () => {
    assert.equal((await run("migrate", "--slug", "1=a")).code, 1)
    seed("candidates.md", readFileSync(FIXTURE, "utf8"))
    assert.equal((await run("migrate", "--slug", "a")).code, 2)
    assert.equal((await run("migrate", "--slug", "9=a")).code, 2)
    assert.equal((await run("migrate", "--slug", "1=A")).code, 2)
    assert.equal((await run("migrate", "--slug", "1=a", "--slug", "1=b")).code, 2)
  })
})

describe("진입점", () => {
  test("orch study list, add, set, migrate 를 이 스크립트에 같은 인자로 넘긴다", async () => {
    const routed = (r: Awaited<ReturnType<typeof throughEntry>>) => {
      assert.equal(r.code, 0, r.stderr)
      return r.started.map((s) => [s.script, s.args])
    }
    const script = "study/study-candidates.ts"
    assert.deepEqual(routed(await throughEntry((start) => orch(["study", "list", "--open"], start), repo)), [[script, ["list", "--open"]]])
    assert.deepEqual(routed(await throughEntry((start) => orch(["study", "add", "--slug", "a", "--topic", "t"], start), repo)), [[script, ["add", "--slug", "a", "--topic", "t"]]])
    assert.deepEqual(routed(await throughEntry((start) => orch(["study", "set", "--slug", "a", "--status", "후보"], start), repo)), [[script, ["set", "--slug", "a", "--status", "후보"]]])
    assert.deepEqual(routed(await throughEntry((start) => orch(["study", "migrate", "--slug", "1=a"], start), repo)), [[script, ["migrate", "--slug", "1=a"]]])
  })
})
