// 미리보기 옆의 *.md 가 그 미리보기의 본문인지 가리는 기준을 본다. 복사와 알림은 board/board-approval.spec.ts 가 본다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { bodyRelation } from "./preview-bodies.ts"
import { findPreviewGenerators } from "./preview-generators.ts"

const relation = (name: string, text = "") => bodyRelation({ dir: "/tmp/s", name, text })

test("content-preview 의 두 틀이 담은 본문을 알아보고, 틀의 다른 글은 본문으로 보지 않는다", () => {
  const found = findPreviewGenerators()!
  const body = "# 제목\n\n- `$&` 와 <b>태그</b>\n"
  for (const generator of [found.github, found.dooray]) {
    const html = readFileSync(join(dirname(generator), "template.html"), "utf8").replace("{{MD_BODY}}", () => body)
    const own = relation("all.html", html)
    assert.ok(own.embeds(body), generator)
    assert.ok(!own.embeds("<body>"), generator)
    assert.ok(!own.embeds("- `$&` 와"), "줄의 일부만 같다")
    const bom = relation(
      "all.html",
      html.replace(body, () => `\uFEFF${body}`),
    )
    assert.ok(bom.embeds(`\uFEFF${body}`), "BOM 으로 시작하는 본문")
  }
})
test("빈 문서는 담긴 본문으로 보지 않는다", () => {
  for (const empty of ["", "\n\n", "  \n"]) assert.ok(!relation("plan.md", "# 계획\n\n  \n\n본문\n").embeds(empty))
})
test("preview 와 body 의 짝, 확장자만 다른 이름을 본문으로 본다", () => {
  for (const [preview, body] of [
    ["preview.html", "body.md"],
    ["preview.2.html", "body.2.md"],
    ["pr-preview-login.html", "pr-body-login.md"],
    ["reply.html", "reply.md"],
    ["reply-preview.html", "reply.md"],
    ["spec.md", "design.md"],
    ["답글.html".normalize("NFC"), "답글.md".normalize("NFD")],
  ])
    assert.ok(relation(preview).named(body), `${preview} ${body}`)
  assert.ok(!relation("preview.html").named("body.2.md"))
  assert.ok(!relation("approval.html").named("body.md"))
  assert.ok(!relation("plan.md").named("design.md"))
})
test("기능 폴더의 스펙은 링크하지 않은 옆 문서도 본문으로 본다", () => {
  const at = (dir: string, name: string) => bodyRelation({ dir, name, text: "# 스펙" }).featureSpec
  assert.ok(at("/r/docs/features/board/x", "spec.md"))
  assert.ok(!at("/r/docs/features/board/x", "flow.md"))
  assert.ok(!at("/r/docs", "spec.md"))
})
test("링크한 문서만 관계로 보고, 이름만 적었거나 다른 폴더를 가리키는 것은 보지 않는다", () => {
  const text = ["[가](a.md) [나](./b.md#절 '제목') [다](<c d.md>)", "[라]: e.md", `[마](${encodeURIComponent("설계")}.md)`, "`f.md` 와 g.md", "[바](../h.md) [사](https://example.com/i.md)"].join("\n")
  const own = relation("spec.md", text)
  assert.deepEqual(
    ["a.md", "b.md", "c d.md", "e.md", "설계.md", "f.md", "g.md", "h.md", "i.md"].filter((name) => own.named(name)),
    ["a.md", "b.md", "c d.md", "e.md", "설계.md"],
  )
  assert.ok(relation("report.html", '<a class="x" href="plan.md?raw#top">').named("plan.md"))
})
