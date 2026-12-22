import { readFile } from "node:fs/promises"

export async function readUiSource(...names) {
  const files = await Promise.all(names.map((name) => readFile(new URL(`../src/${name}`, import.meta.url), "utf8")))
  return files.join("\n")
}

export async function readStyles() {
  const entry = await readUiSource("styles.css")
  const names = [...entry.matchAll(/@import "\.\/(styles\/[^"]+\.css)";/g)].map((match) => match[1])
  return readUiSource(...names)
}
