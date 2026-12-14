// 손그림 Mermaid 그림에서 classDef 색이 노드 글자를 가리지 않는지 본다.
// fixtures/hand-drawn-classdef.svg 는 mermaid-cli 12.2.0 이 handDrawn 과 classDef 두 개(연한 fill, 진한 stroke)로
// 실제 렌더한 SVG 다. 크기를 줄이려고 path 의 d 값만 `M0 0` 으로 바꿨다.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { classDefNames, dropClassPathStroke } from '../scripts/hand-drawn.ts'

const RENDERED = readFileSync(join(import.meta.dirname, 'fixtures', 'hand-drawn-classdef.svg'), 'utf8')
const SOURCE = `flowchart LR
  A[요청] --> B[처리]
  classDef request fill:#dbeafe,stroke:#1d4ed8
  classDef service fill:#e1f3e8,stroke:#1d7a46
  class A request
  class B service
`

function rgb(color: string): [number, number, number] {
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim())
  if (hex) return [0, 2, 4].map((i) => Number.parseInt(hex[1].slice(i, i + 2), 16)) as [number, number, number]
  const fn = /^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/i.exec(color.trim())
  if (fn) return [Number(fn[1]), Number(fn[2]), Number(fn[3])]
  throw new Error(`읽지 못한 색: ${color}`)
}

// WCAG 2 의 상대 휘도와 대비비
function contrast(a: string, b: string): number {
  const luminance = (color: string) => {
    const [r, g, bl] = rgb(color).map((v) => {
      const c = v / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

// 노드마다 빗금 path 가 실제로 칠해질 색과 글자 색을 낸다. !important 규칙이 있으면 속성 색보다 앞선다
function nodeColors(svg: string): { name: string; hachure: string; text: string }[] {
  const css = /<style[^>]*>([\s\S]*?)<\/style>/.exec(svg)?.[1] ?? ''
  const text = /\.label text,[^{]*\{[^}]*?\bfill:([^;}]+)/.exec(css)?.[1]
  assert.ok(text, '글자 색 규칙이 있다')
  const nodes = [...svg.matchAll(/<g class="rough-node ([^"]+)"[^>]*><g class="basic label-container"[^>]*><path [^>]*?stroke="([^"]+)"/g)]
  assert.ok(nodes.length > 0, '손그림 노드가 있다')
  return nodes.map(([, classes, attribute]) => {
    const name = classes.split(/\s+/).at(-1)!
    const rule = new RegExp(`\\.${name} path\\{[^}]*?(?:^|;|\\{)stroke:([^;}]+)`).exec(css)
    const hachure = (rule?.[1] ?? attribute).replace(/!important/, '')
    return { name, hachure, text }
  })
}

describe('손그림 classDef 빗금', () => {
  test('렌더 결과 그대로면 classDef 의 진한 stroke 가 빗금을 칠해 글자와 대비가 낮다', () => {
    const low = nodeColors(RENDERED).filter(({ hachure, text }) => contrast(hachure, text) < 4.5)
    assert.deepEqual(
      low.map(({ name }) => name),
      ['request', 'service'],
    )
  })

  test('stroke 규칙을 뺀 뒤에는 모든 노드의 빗금 색이 글자 색과 4.5:1 이상 대비된다', () => {
    const fixed = dropClassPathStroke(RENDERED, classDefNames(SOURCE))
    for (const { name, hachure, text } of nodeColors(fixed)) {
      assert.ok(contrast(hachure, text) >= 4.5, `${name}: 빗금 ${hachure}, 글자 ${text}, 대비 ${contrast(hachure, text).toFixed(2)}`)
    }
  })

  test('classDef path 규칙의 fill 과 다른 요소(rect 등) 규칙, stroke-width 는 그대로 둔다', () => {
    const fixed = dropClassPathStroke(RENDERED, classDefNames(SOURCE))
    assert.match(fixed, /\.request path\{fill:rgb\(219, 234, 254\)!important;?\}/)
    assert.match(fixed, /\.request rect\{fill:rgb\(219, 234, 254\)!important;stroke:rgb\(29, 78, 216\)!important;/)
    const css = 'x<style>#s .a path{stroke-width:2px;stroke:#000;fill:#fff}#s .b path{stroke:#111}</style><path stroke="#eee"/>'
    assert.equal(dropClassPathStroke(css, new Set(['a'])), 'x<style>#s .a path{stroke-width:2px;fill:#fff}#s .b path{stroke:#111}</style><path stroke="#eee"/>')
  })

  test('classDef 이름은 쉼표로 묶은 것까지 모으고, classDef 가 없으면 SVG 를 바꾸지 않는다', () => {
    assert.deepEqual([...classDefNames('flowchart LR\n  classDef a,b fill:#fff\n  classDef c-1 stroke:#000\n')], ['a', 'b', 'c-1'])
    assert.equal(dropClassPathStroke(RENDERED, classDefNames('flowchart LR\nA --> B')), RENDERED)
  })
})
