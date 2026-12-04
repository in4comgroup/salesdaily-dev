export function unwrapCodeBlock(text: string): string {
  const answer = text.trim()
  const fenced = /^\x60{3}[\w-]*[ \t]*\r?\n([\s\S]+)\r?\n\x60{3}$/.exec(answer)
  return fenced ? fenced[1].trim() : answer
}
