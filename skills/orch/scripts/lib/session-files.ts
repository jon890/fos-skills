import { readFileSync, statSync } from 'node:fs'

export type SessionFileReader = <T>(file: string, parse: (text: string) => T) => T

export const readSessionFile: SessionFileReader = (file, parse) => parse(readFileSync(file, 'utf8'))

// 기간이 달라져도 파일이 그대로면 판독한 사건을 다시 쓴다.
export function createSessionFileReader(): SessionFileReader {
  const files = new Map<string, { size: number; mtime: number; inode: number; parse: (text: string) => unknown; value: unknown }>()
  return <T>(file: string, parse: (text: string) => T): T => {
    const stat = statSync(file)
    const cached = files.get(file)
    if (cached && cached.size === stat.size && cached.mtime === stat.mtimeMs && cached.inode === stat.ino && cached.parse === parse) return cached.value as T
    const value = readSessionFile(file, parse)
    files.set(file, { size: stat.size, mtime: stat.mtimeMs, inode: stat.ino, parse, value })
    return value
  }
}
