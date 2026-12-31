import type { SelectionError } from "./selection.ts"

export type Line = { label: string; tone: "accent" | "warning" | "success" | "danger" | "neutral"; title: string; detail?: string }
export type BoardView = { attention: Line[]; history: Line[]; warnings: string[] }
export type Ref = { key: string; version: string }
export type Query = ({ part: "list" } | { part: "results" | "board"; repo: Ref }) & { cursor: string | null; version: string | null }
export type Answer = { ok: true; version: string; next: string | null; text: string } | { ok: false; kind: SelectionError }
