#!/usr/bin/env node
/**
 * Validates i18n dictionaries (Admin Web JSON + Desktop TS) for:
 *  - Matching locale file sets and flattened key sets between zh-CN and en
 *  - Matching {{placeholder}} interpolation variables
 *  - No leaked CJK characters in English values (except explicit whitelist)
 *  - Optional (--scan-web, enabled by default): no stray hardcoded CJK in Web UI code
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEB_SRC = path.join(ROOT, 'crabot-admin/web/src')
const WEB_LOCALES = path.join(WEB_SRC, 'i18n/locales')
const DESKTOP_I18N = path.join(ROOT, 'crabot-desktop/src/i18n.ts')

const CJK_RE = /[\u4e00-\u9fff]/
const PLACEHOLDER_RE = /\{\{(\w+)\}\}/g
const EN_CJK_WHITELIST = new Set(['简体中文'])
const scanWeb = !process.argv.includes('--no-scan-web')

function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      flatten(v, key, out)
    } else {
      out[key] = String(v ?? '')
    }
  }
  return out
}

function placeholders(str) {
  return [...new Set([...str.matchAll(PLACEHOLDER_RE)].map(m => m[1]))].sort()
}

function compareMaps(label, zhMap, enMap, errors) {
  const zhKeys = new Set(Object.keys(zhMap))
  const enKeys = new Set(Object.keys(enMap))
  for (const k of zhKeys) {
    if (!enKeys.has(k)) errors.push(`[${label}] missing key in en: ${k}`)
  }
  for (const k of enKeys) {
    if (!zhKeys.has(k)) errors.push(`[${label}] extra key in en (missing in zh-CN): ${k}`)
  }
  for (const k of zhKeys) {
    if (!enKeys.has(k)) continue
    const zp = placeholders(zhMap[k])
    const ep = placeholders(enMap[k])
    if (zp.join(',') !== ep.join(',')) {
      errors.push(`[${label}] placeholder mismatch for "${k}": zh-CN={${zp.join(',')}} vs en={${ep.join(',')}}`)
    }
    if (CJK_RE.test(enMap[k]) && !EN_CJK_WHITELIST.has(enMap[k].trim())) {
      errors.push(`[${label}] CJK characters found in en value for "${k}": ${enMap[k]}`)
    }
  }
}

function parseDesktopDict(source) {
  const parseBlock = langKey => {
    const marker = langKey === 'zh-CN' ? "'zh-CN': {" : '  en: {'
    const start = source.indexOf(marker)
    if (start === -1) throw new Error(`Cannot locate ${langKey} block in crabot-desktop/src/i18n.ts`)
    let depth = 0
    let idx = source.indexOf('{', start)
    const blockStart = idx
    for (; idx < source.length; idx++) {
      const ch = source[idx]
      if (ch === "'" || ch === '"') {
        const quote = ch
        idx++
        while (idx < source.length) {
          if (source[idx] === '\\') { idx += 2; continue }
          if (source[idx] === quote) break
          idx++
        }
        continue
      }
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) break
      }
    }
    const body = source.slice(blockStart + 1, idx)
    const map = {}
    const entryRe = /'([^']+)'\s*:\s*'((?:\\.|[^'\\])*)'/g
    for (const m of body.matchAll(entryRe)) {
      map[m[1]] = m[2].replace(/\\n/g, '\n').replace(/\\'/g, "'")
    }
    return map
  }
  return { zh: parseBlock('zh-CN'), en: parseBlock('en') }
}

function stripCommentsAndCheck(filePath) {
  const lines = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/)
  const hits = []
  let inBlock = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (raw.includes('i18n-ignore')) continue
    let line = raw
    if (inBlock) {
      const end = line.indexOf('*/')
      if (end === -1) continue
      line = line.slice(end + 2)
      inBlock = false
    }
    // remove single-line /* ... */ blocks
    line = line.replace(/\/\*[\s\S]*?\*\//g, '')
    const open = line.indexOf('/*')
    if (open !== -1) {
      line = line.slice(0, open)
      inBlock = true
    }
    const trimmed = line.trim()
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue
    // strip trailing // comments outside strings roughly
    const commentIdx = line.search(/(?<!:)\/\//)
    if (commentIdx !== -1) line = line.slice(0, commentIdx)
    if (CJK_RE.test(line)) {
      hits.push({ line: i + 1, text: trimmed.slice(0, 120) })
    }
  }
  return hits
}

function walkWebFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'test', '__tests__'].includes(entry.name)) continue
      if (full === WEB_LOCALES) continue
      walkWebFiles(full, out)
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const errors = []

// 1. Admin Web JSON dictionaries
const zhDir = path.join(WEB_LOCALES, 'zh-CN')
const enDir = path.join(WEB_LOCALES, 'en')
const zhFiles = fs.readdirSync(zhDir).filter(f => f.endsWith('.json')).sort()
const enFiles = fs.readdirSync(enDir).filter(f => f.endsWith('.json')).sort()
if (zhFiles.join(',') !== enFiles.join(',')) {
  errors.push(`[web] namespace file mismatch: zh-CN=[${zhFiles.join(', ')}] vs en=[${enFiles.join(', ')}]`)
}
let webKeyCount = 0
for (const file of zhFiles) {
  if (!enFiles.includes(file)) continue
  const zhJson = JSON.parse(fs.readFileSync(path.join(zhDir, file), 'utf-8'))
  const enJson = JSON.parse(fs.readFileSync(path.join(enDir, file), 'utf-8'))
  const zhMap = flatten(zhJson)
  const enMap = flatten(enJson)
  webKeyCount += Object.keys(zhMap).length
  compareMaps(`web:${file}`, zhMap, enMap, errors)
}

// 2. Desktop TS dictionary
const desktopSource = fs.readFileSync(DESKTOP_I18N, 'utf-8')
const { zh: desktopZh, en: desktopEn } = parseDesktopDict(desktopSource)
const desktopKeyCount = Object.keys(desktopZh).length
compareMaps('desktop:i18n.ts', desktopZh, desktopEn, errors)

// 3. Optional hardcoded CJK scan across crabot-admin/web/src
let cjkHits = 0
if (scanWeb) {
  for (const file of walkWebFiles(WEB_SRC)) {
    const hits = stripCommentsAndCheck(file)
    for (const h of hits) {
      cjkHits++
      errors.push(`[hardcoded-cjk] ${path.relative(ROOT, file)}:${h.line}: ${h.text}`)
    }
  }
}

if (errors.length > 0) {
  console.error(`i18n check failed with ${errors.length} issue(s):`)
  for (const e of errors.slice(0, 100)) console.error(`  - ${e}`)
  if (errors.length > 100) console.error(`  ... and ${errors.length - 100} more`)
  process.exit(1)
}

console.log(
  `i18n check passed: ${zhFiles.length} web namespaces (${webKeyCount} keys), desktop (${desktopKeyCount} keys)` +
  (scanWeb ? ', 0 hardcoded CJK lines in web/src' : ' (web scan skipped)'),
)
