import type { SelectionError } from "./selection.ts"

export type Line = { label: string; tone: "accent" | "warning" | "success" | "danger" | "neutral"; title: string; detail?: string }
export type Results = { history: Line[]; sources: Record<string, string | null> }
export type BoardView = Results & { attention: Line[] }
export type Ref = { key: string; version: string }
export type Query = ({ part: "list" } | { part: "results" | "board"; repo: Ref }) & { cursor: string | null; version: string | null }
export type Answer = { ok: true; version: string; next: string | null; text: string } | { ok: false; kind: SelectionError }
