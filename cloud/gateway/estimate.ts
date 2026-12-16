// Peak rates, in micro-yuan. Estimates are local to the gateway. Never use page
// counts, pricing or token estimates supplied by the browser.
export type EstimateDetails =
  | {
      basis: 'chat'
      estimatedInput: number
      fileTokens: number
      search: boolean
      outputLimit: number
    }
  | { basis: 'pdf-tree' | 'fallback'; pages: number }
  | { basis: 'image' | 'converted' | 'text' }
  | { basis: 'tts'; characters: number }
  | { basis: 'asr'; seconds: number }

const pageRate = 1500
const contextLimit = 1048576
export const imageTokens = 1024 // https://api-docs.deepseek.com/zh-cn/guides/vision/

// Cheap hint for conventional PDFs. Do not decompress object streams, render
// pages or execute third-party document parsers in the key-holding process.
// Only use a leaf count corroborated by the page tree. Other formats and
// ambiguous PDFs fall back to the operator's allowance.
function pdfPages(data: Buffer) {
  if (data.subarray(0, 5).toString() !== '%PDF-') {
    return
  }
  const text = data.toString('latin1')
  if (/\/(?:ObjStm|Encrypt)\b/.test(text)) {
    return
  }
  let leaves = 0
  const page = /\/Type\s*\/Page\b/g
  while (page.test(text)) {
    if (++leaves > 1000) {
      return
    }
  }
  if (!leaves || !/\/Type\s*\/Pages\b/.test(text)) {
    return
  }
  let largest = 0
  for (const match of text.matchAll(/\/Count\s+(\d{1,9})\b/g)) {
    largest = Math.max(largest, Number(match[1]))
  }
  return largest === leaves ? leaves : undefined
}

export function estimateFile(
  data: Buffer,
  name: string,
  purpose: string,
  fallbackPages: number
): { hold: number; tokens: number; details: EstimateDetails } {
  if (purpose === 'rich_layout_recognition') {
    const count = pdfPages(data)
    const pages = count ?? fallbackPages
    return {
      hold: pages * pageRate,
      tokens: Math.min(contextLimit, pages * 2048),
      details: { basis: count ? 'pdf-tree' : 'fallback', pages },
    }
  }
  if (purpose === 'image') {
    return { hold: 0, tokens: imageTokens, details: { basis: 'image' } }
  }
  // Spreadsheets and e-books expand when converted by the provider.
  const converted = /\.(xlsx?|epub|mobi)$/i.test(name)
  const tokens = Math.min(contextLimit, Math.max(data.length, converted ? 65536 : 1024))
  return { hold: 0, tokens, details: { basis: converted ? 'converted' : 'text' } }
}

export function estimateChat(
  body: string,
  fileTokens: number,
  search: boolean,
  outputLimit: number
): { hold: number; details: EstimateDetails } {
  const input = Math.min(
    contextLimit,
    Buffer.byteLength(body) + 4096 + fileTokens + (search ? 65536 : 0)
  )
  return {
    hold: input * 2 + outputLimit * 8,
    details: { basis: 'chat', estimatedInput: input, fileTokens, search, outputLimit },
  }
}
