// 저장 파일 목차를 만드는 명령(scripts/docs/render-schema-index.ts)의 테스트.
// 프로세스를 띄우지 않고 main 에 임시 root 를 주어 부른다. 저장소의 실제 목차는 scripts/repo-checks/stored-schemas.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../../modules/testkit/temp.ts"
import { DOC, END, main, renderIndex, replaceIndex, schemaProblems, START, type Schema } from "./render-schema-index.ts"

type Hook = { after(fn: () => void): void }

const stored = (path: string, summary = `${path} 를 적는다.`) => ({ path, summary, cleanup: "지우지 않는다." })

function fixture(t: Hook, schemas: Record<string, unknown>, doc = `# 저장 모델\n\n앞 문단\n\n${START}\n${END}\n\n뒤 문단\n`) {
  const root = tempDir("schema-index-", t)
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  for (const [path, value] of Object.entries(schemas)) write(path, `export const STORED = ${JSON.stringify(value)}\n`)
  write(DOC, doc)
  const run = async (...args: string[]) => {
    let stdout = ""
    let stderr = ""
    const code = await main(
      args,
      root,
      (text) => void (stdout += text),
      (text) => void (stderr += text),
    )
    return { code, stdout, stderr }
  }
  return { run, doc: () => readFileSync(join(root, DOC), "utf8") }
}

describe("render-schema-index 명령", () => {
  test("여러 스킬의 schema 파일을 경로 순서로 모아 표시 사이에만 쓰고, 다시 돌리면 바꾸지 않는다", async (t) => {
    const f = fixture(t, {
      "skills/b/scripts/z.schema.ts": stored("store/loop/a.json"),
      "skills/a/scripts/lib/y.schema.ts": stored("store/loop/b.json"),
      "skills/a/node_modules/x/x.schema.ts": stored("store/loop/c.json"),
    })
    assert.deepEqual(await f.run(), { code: 0, stdout: `${DOC}\n`, stderr: "" })
    const rows = [
      "| `store/loop/a.json` | store/loop/a.json 를 적는다. | [`z.schema.ts`](../skills/b/scripts/z.schema.ts) |",
      "| `store/loop/b.json` | store/loop/b.json 를 적는다. | [`y.schema.ts`](../skills/a/scripts/lib/y.schema.ts) |",
    ]
    const doc = f.doc()
    assert.ok(doc.startsWith(`# 저장 모델\n\n앞 문단\n\n${START}\n\n### `))
    assert.ok(doc.endsWith(`\n\n${END}\n\n뒤 문단\n`))
    assert.ok(doc.includes(`\n\n| 경로 | 담는 것 | 형식 |\n| --- | --- | --- |\n${rows.join("\n")}\n\n### `))
    assert.ok(!doc.includes("c.json"))
    assert.deepEqual(await f.run(), { code: 0, stdout: "", stderr: "" })
    assert.equal((await f.run("--check")).code, 0)
  })

  test("스킬, 내보내기 전용 스킬, 확장, 공용 모듈의 schema 파일을 모두 읽고 다른 폴더는 읽지 않는다", async (t) => {
    const read = ["skills/a/a.schema.ts", "export-only-skills/a/b.schema.ts", "extensions/a/c.schema.ts", "modules/a/d.schema.ts"]
    const f = fixture(t, Object.fromEntries([...read, "docs/e.schema.ts"].map((file) => [file, stored(`${file}.json`)])))
    assert.equal((await f.run()).code, 0)
    for (const file of read) assert.ok(f.doc().includes(`| \`${file}.json\` |`), file)
    assert.ok(!f.doc().includes("e.schema.ts"))
  })

  test("--check 는 목차가 다르면 1 로 끝나고 돌릴 명령을 알리며 문서를 고치지 않는다", async (t) => {
    const f = fixture(t, { "skills/a/a.schema.ts": stored("store/a.json") })
    const before = f.doc()
    const done = await f.run("--check")
    assert.equal(done.code, 1)
    assert.match(done.stderr, /docs\/data-schema\.md .*node scripts\/docs\/render-schema-index\.ts/)
    assert.equal(f.doc(), before)
  })

  test("STORED 가 규칙에 어긋나면 1 로 끝나고 문서를 고치지 않는다", async (t) => {
    const f = fixture(t, { "skills/a/a.schema.ts": { path: "store/a.json", summary: "적는다.", cleanup: "" } })
    const before = f.doc()
    const done = await f.run()
    assert.equal(done.code, 1)
    assert.match(done.stderr, /skills\/a\/a\.schema\.ts: STORED\.cleanup/)
    assert.equal(f.doc(), before)
  })

  test("문서에 표시가 없거나 모르는 인자를 주면 2 로 끝난다", async (t) => {
    const f = fixture(t, { "skills/a/a.schema.ts": stored("store/a.json") }, "# 저장 모델\n")
    assert.equal((await f.run()).code, 2)
    assert.equal((await f.run("--chekc")).code, 2)
    assert.equal(f.doc(), "# 저장 모델\n")
  })
})

describe("STORED 규칙", () => {
  const one = (value: unknown): Schema[] => [{ file: "a.schema.ts", stored: value }]

  test("칸이 비었거나 STORED 를 내보내지 않으면 채울 칸을 알린다", () => {
    assert.deepEqual(schemaProblems(one({ path: "store/a.json", summary: " ", cleanup: "지우지 않는다." })), ["a.schema.ts: STORED.summary 를 채운다"])
    assert.equal(schemaProblems(one(undefined)).length, 3)
  })

  test("summary 가 한 문장이 아니면 알리고, 파일 이름의 점은 문장 끝으로 세지 않는다", () => {
    for (const summary of ["적는다. 또 적는다.", "마침표가 없다", "줄이\n나뉜다."]) assert.match(schemaProblems(one(stored("store/a.json", summary)))[0] ?? "", /한 문장/, summary)
    assert.deepEqual(schemaProblems(one(stored("store/a.json", "`loop.json` 과 a.ts 를 함께 적는다."))), [])
  })

  test("같은 경로를 두 파일이 정의하면 두 파일을 모두 알린다", () => {
    const problems = schemaProblems([
      { file: "a.schema.ts", stored: stored("store/a.json") },
      { file: "b.schema.ts", stored: stored("store/a.json") },
    ])
    assert.equal(problems.length, 1)
    assert.match(problems[0], /^b\.schema\.ts: store\/a\.json 는 a\.schema\.ts /)
  })
})

describe("목차 글", () => {
  // 제목 줄마다 그 아래 글
  const sections = (...paths: string[]) => {
    const text = renderIndex(paths.map((path, i) => ({ file: `skills/a/${i}.schema.ts`, stored: stored(path) })))
    return new Map(
      text
        .replace(END, "")
        .split("\n### ")
        .slice(1)
        .map((part): [string, string] => [part.split("\n", 1)[0], part.slice(part.indexOf("\n")).trim()]),
    )
  }

  test("형식을 폴더의 절에 나눠 담고, 옮긴 형식이 없는 절에도 제목과 한 줄을 둔다", () => {
    const paths = ["store/loop/a.json", "store/gh/cache/<키>.json", "~/.cache/orch/b.json", "peer-boundary.json", "store/unknown/c.json"]
    const found = sections(...paths)
    const at = (path: string) => [...found].filter(([, body]) => body.includes(`| \`${path}\` |`)).map(([title]) => title)
    assert.deepEqual(paths.map(at), [["`loop/` 상주 루프와 코디네이터 터미널"], ["`gh/` GitHub 조회 캐시와 호출 기록"], ["`~/.cache/orch/` 머신 폴더"], ["그 밖의 파일"], ["그 밖의 파일"]])
    assert.equal(found.get("`notices/` 이미 알린 것의 표시"), "아직 옮긴 형식이 없다.")
    assert.deepEqual([...sections().keys()], [...found.keys()])
  })

  test("한 폴더에 형식을 더해도 다른 폴더의 절은 바뀌지 않는다", () => {
    const [before, after] = [sections("store/loop/a.json"), sections("store/loop/a.json", "store/notices/b.json")]
    assert.deepEqual(
      [...after].filter(([title, body]) => before.get(title) !== body).map(([title]) => title),
      ["`notices/` 이미 알린 것의 표시"],
    )
  })

  test("설명의 세로줄은 표가 깨지지 않게 바꾼다", () => {
    assert.match(renderIndex([{ file: "skills/a/a.schema.ts", stored: stored("store/a.json", "a|b 를 적는다.") }]), /\| a\\\|b 를 적는다\. \|/)
  })

  test("시작 표시와 끝 표시가 한 쌍이 아니면 자리를 정하지 않는다", () => {
    for (const doc of ["", START, `${END}\n${START}`, `${START}${END}${START}${END}`, `${START}${END}${END}`]) assert.equal(replaceIndex(doc, "목차"), null, doc)
    assert.equal(replaceIndex(`앞${START}옛 목차${END}뒤`, "목차"), "앞목차뒤")
  })
})
