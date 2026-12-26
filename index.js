import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'paper-qa'
export const inject = ['tools']
const HERE = path.dirname(fileURLToPath(import.meta.url))

const CJK_TEST = /[\u3400-\u4dbf\u4e00-\u9fff]/u
const CJK_GLOBAL = /[\u3400-\u4dbf\u4e00-\u9fff]/gu
const MAX_ISSUES = 80

function readText(file) {
  return readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
}

function stripComments(text) {
  let out = ''
  let inComment = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\n') {
      inComment = false
      out += '\n'
      continue
    }
    if (inComment) {
      out += ' '
      continue
    }
    if (ch === '%') {
      let slashes = 0
      for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) slashes++
      if (slashes % 2 === 0) {
        inComment = true
        out += ' '
        continue
      }
    }
    out += ch
  }
  return out
}

function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

function cjkCount(text) {
  return (text.match(CJK_GLOBAL) || []).length
}

function snippet(text, limit = 120) {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1)}…` : oneLine
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function addIssue(issues, severity, code, line, message) {
  issues.push({ severity, code, line, message })
}

function resolveProjectDir(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('project_dir must be a non-empty path')
  const root = path.resolve(value)
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Project directory not found: ${root}`)
  return root
}

function resolveProjectFile(value, projectDir) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('file path must be a non-empty path')
  const requested = path.resolve(projectDir, value)
  const relative = path.relative(projectDir, requested)
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`File must stay inside project_dir: ${value}`)
  if (!existsSync(requested) || !statSync(requested).isFile()) throw new Error(`File not found: ${requested}`)
  return requested
}

function detectMain(projectDir, requested) {
  if (requested) return resolveProjectFile(requested, projectDir)
  const names = readdirSync(projectDir).filter(name => name.endsWith('.tex') && !name.startsWith('.'))
  if (names.length === 0) throw new Error(`No .tex files found in ${projectDir}`)
  for (const preferred of ['main.tex', 'paper.tex', 'manuscript.tex', 'myself.tex', 'test.tex']) {
    if (names.includes(preferred)) return path.join(projectDir, preferred)
  }
  names.sort((a, b) => statSync(path.join(projectDir, b)).size - statSync(path.join(projectDir, a)).size)
  return path.join(projectDir, names[0])
}

function readIfExists(file) {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}

function parseBibKeys(projectDir) {
  const keys = new Set()
  let count = 0
  for (const name of readdirSync(projectDir)) {
    if (!name.toLowerCase().endsWith('.bib')) continue
    const bib = readIfExists(path.join(projectDir, name))
    for (const match of bib.matchAll(/@(?!string\b|comment\b|preamble\b)[A-Za-z]+\s*\{\s*([^,\s]+)\s*,/gi)) {
      keys.add(match[1])
      count++
    }
  }
  return { keys, count }
}

function mathSpans(source) {
  const spans = []
  const ranges = []
  const envRe = /\\begin\{(equation|align|gather|multline|eqnarray|flalign|alignat)\*?\}[\s\S]*?\\end\{\1\*?\}/g
  for (const match of source.matchAll(envRe)) {
    spans.push({ line: lineOf(source, match.index), text: match[0], kind: 'display' })
    ranges.push([match.index, match.index + match[0].length])
  }
  for (const re of [/\\\[[\s\S]*?\\\]/g, /\\\([\s\S]*?\\\)/g]) {
    for (const match of source.matchAll(re)) {
      spans.push({ line: lineOf(source, match.index), text: match[0], kind: 'display' })
      ranges.push([match.index, match.index + match[0].length])
    }
  }

  const chars = [...source]
  for (const [start, end] of ranges) {
    for (let i = start; i < end; i++) if (chars[i] !== '\n') chars[i] = ' '
  }
  const masked = chars.join('')
  let open = -1
  let openLine = 0
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i]
    if (ch === '\\') { i++; continue }
    if (ch !== '$') continue
    if (masked[i + 1] === '$') {
      const end = masked.indexOf('$$', i + 2)
      if (end < 0) break
      spans.push({ line: lineOf(source, i), text: source.slice(i, end + 2), kind: 'display' })
      i = end + 1
      continue
    }
    if (open < 0) {
      open = i
      openLine = lineOf(source, i)
    } else {
      spans.push({ line: openLine, text: source.slice(open, i + 1), kind: 'inline' })
      open = -1
    }
  }
  return { spans, unbalancedDollar: open >= 0 ? openLine : 0 }
}

function checkBalance(source, issues) {
  let balance = 0
  let negativeAt = -1
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\\') { i++; continue }
    if (source[i] === '{') balance++
    if (source[i] === '}') {
      balance--
      if (balance < 0 && negativeAt < 0) negativeAt = i
    }
  }
  if (negativeAt >= 0) addIssue(issues, 'error', 'brace-balance', lineOf(source, negativeAt), 'Closing brace has no matching opening brace.')
  if (balance > 0) addIssue(issues, 'error', 'brace-balance', 0, `${balance} opening brace(s) are not closed.`)

  const stack = []
  const tokens = [...source.matchAll(/\\(begin|end)\{([^}]+)\}/g)]
  for (const token of tokens) {
    const kind = token[1]
    const env = token[2]
    const line = lineOf(source, token.index)
    if (kind === 'begin') stack.push({ env, line })
    else if (stack.length === 0) addIssue(issues, 'error', 'environment-balance', line, `\\end{${env}} has no matching \\begin.`)
    else {
      const top = stack.pop()
      if (top.env !== env) addIssue(issues, 'error', 'environment-balance', line, `Expected \\end{${top.env}} to close the environment opened at line ${top.line}, found \\end{${env}}.`)
    }
  }
  for (const left of stack) addIssue(issues, 'error', 'environment-balance', left.line, `\\begin{${left.env}} is not closed.`)
}

function auditSource(source, mainPath, projectDir, options = {}) {
  const clean = stripComments(source)
  const issues = []
  const checkFloats = options.require_english_floats !== false

  const math = mathSpans(clean)
  for (const span of math.spans) {
    const count = cjkCount(span.text)
    if (count > 0) {
      addIssue(issues, 'error', 'chinese-in-math', span.line, `${count} Chinese character(s) in ${span.kind} math mode: ${snippet(span.text)}`)
    }
  }
  if (math.unbalancedDollar) addIssue(issues, 'error', 'unbalanced-math', math.unbalancedDollar, 'Inline math dollar delimiter is not closed.')

  if (checkFloats) {
    for (const env of ['figure', 'figure*', 'table', 'table*', 'algorithm']) {
      const re = new RegExp(`\\\\begin\\{${escapeRegExp(env)}\\}[\\s\\S]*?\\\\end\\{${escapeRegExp(env)}\\}`, 'g')
      for (const match of clean.matchAll(re)) {
        const count = cjkCount(match[0])
        if (count > 0) {
          addIssue(issues, 'error', 'chinese-in-english-float', lineOf(clean, match.index), `${env} contains ${count} Chinese character(s); captions, tables and pseudocode are required to be English: ${snippet(match[0])}`)
        }
      }
    }
  }

  const draftPatterns = [
    [/\\textcolor\b/g, 'color-markup'],
    [/\\color(?:\[[^\]]*\])?\{/g, 'color-markup'],
    [/\\ifshowoutline\b|\\showoutlinetrue\b|\\ifshowexample\b|\\showexampletrue\b/g, 'draft-switch'],
    [/【|】/g, 'draft-heading'],
    [/\bTODO\b|\bTBD\b|待补|此处展开|待写|留给你/g, 'placeholder'],
  ]
  for (const [re, code] of draftPatterns) {
    for (const match of clean.matchAll(re)) {
      addIssue(issues, 'error', code, lineOf(clean, match.index), `Draft or presentation marker remains: ${snippet(match[0])}`)
    }
  }

  const labels = [...clean.matchAll(/\\label\{([^}]+)\}/g)]
  const labelCounts = new Map()
  for (const match of labels) {
    const key = match[1]
    const line = lineOf(clean, match.index)
    if (labelCounts.has(key)) addIssue(issues, 'error', 'duplicate-label', line, `Duplicate label: ${key} (first at line ${labelCounts.get(key)}).`)
    else labelCounts.set(key, line)
  }
  const reportedRefs = new Set()
  for (const match of clean.matchAll(/\\(?:eq)?ref\{([^}]+)\}/g)) {
    const key = match[1]
    if (!labelCounts.has(key) && !reportedRefs.has(key)) {
      reportedRefs.add(key)
      addIssue(issues, 'error', 'undefined-reference', lineOf(clean, match.index), `Reference target does not exist: ${key}`)
    }
  }

  const bib = parseBibKeys(projectDir)
  const reportedCites = new Set()
  for (const match of clean.matchAll(/\\[A-Za-z]*cite[A-Za-z]*\*?(?:\[[^\]]*\])*\{([^}]+)\}/g)) {
    for (const key of match[1].split(',').map(item => item.trim()).filter(Boolean)) {
      if (!bib.keys.has(key) && !reportedCites.has(key)) {
        reportedCites.add(key)
        addIssue(issues, 'error', 'undefined-citation', lineOf(clean, match.index), `Citation key not found in project .bib files: ${key}`)
      }
    }
  }
  if (bib.count === 0 && clean.includes('\\cite')) addIssue(issues, 'warning', 'bibliography-unavailable', 0, 'Citations are present but no readable .bib entries were found in project_dir; citation keys were not validated.')

  const mainDir = path.dirname(mainPath)
  for (const match of clean.matchAll(/\\includegraphics\*?(?:\[[^\]]*\])?\{([^}]+)\}/g)) {
    const ref = match[1].trim()
    if (ref.includes('\\') || ref.includes('#')) continue
    const variants = path.extname(ref) ? [ref] : [ref, `${ref}.pdf`, `${ref}.png`, `${ref}.jpg`, `${ref}.jpeg`, `${ref}.eps`]
    const candidates = variants.flatMap(item => [path.resolve(mainDir, item), path.resolve(projectDir, 'figures', item), path.resolve(projectDir, item)])
    if (!candidates.some(candidate => existsSync(candidate))) addIssue(issues, 'error', 'missing-graphic', lineOf(clean, match.index), `Included graphic was not found: ${ref}`)
  }

  for (const match of clean.matchAll(/\\(?:input|include)\{([^}]+)\}/g)) {
    const ref = match[1].trim()
    if (ref.includes('\\') || ref.includes('#')) continue
    if (!/[\\/]/.test(ref) && !/\.tex$/i.test(ref)) continue
    const variants = path.extname(ref) ? [ref] : [ref, `${ref}.tex`]
    const candidates = variants.flatMap(item => [path.resolve(mainDir, item), path.resolve(projectDir, item)])
    if (!candidates.some(candidate => existsSync(candidate))) addIssue(issues, 'error', 'missing-input', lineOf(clean, match.index), `Input file was not found: ${ref}`)
  }

  checkBalance(clean, issues)
  if (cjkCount(clean) === 0) addIssue(issues, 'warning', 'no-chinese-text', 0, 'No Chinese text was found. The English-float policy was applied, but no Chinese manuscript was detected.')

  const metrics = {
    lines: source.split('\n').length,
    cjk_characters: cjkCount(clean),
    labels: labels.length,
    figures: [...clean.matchAll(/\\begin\{figure\*?\}/g)].length,
    tables: [...clean.matchAll(/\\begin\{table\*?\}/g)].length,
    algorithms: [...clean.matchAll(/\\begin\{algorithm\}/g)].length,
    proofs: [...clean.matchAll(/\\begin\{(?:IEEEproof|proof|Proof)\}/g)].length,
    display_math: math.spans.filter(span => span.kind === 'display').length,
    inline_math: math.spans.filter(span => span.kind === 'inline').length,
    citation_keys: bib.keys.size,
    checked_english_floats: checkFloats,
  }
  return { issues, metrics }
}

function sortIssues(issues) {
  const rank = { error: 0, warning: 1 }
  return [...issues].sort((a, b) => rank[a.severity] - rank[b.severity] || a.line - b.line || a.code.localeCompare(b.code))
}

function formatAuditReport(mainPath, result) {
  const issues = sortIssues(result.issues)
  const errors = issues.filter(issue => issue.severity === 'error').length
  const warnings = issues.length - errors
  const lines = [
    `Paper QA audit: ${errors === 0 ? 'PASS' : 'FAIL'} (${errors} error(s), ${warnings} warning(s))`,
    `File: ${mainPath}`,
    ...Object.entries(result.metrics).map(([key, value]) => `${key}: ${value}`),
    '',
  ]
  if (issues.length === 0) lines.push('No issues found by the static checks.')
  const limit = Math.min(issues.length, MAX_ISSUES)
  for (let i = 0; i < limit; i++) {
    const issue = issues[i]
    lines.push(`[${issue.severity}] ${issue.code}${issue.line ? ` (line ${issue.line})` : ''}: ${issue.message}`)
  }
  if (issues.length > limit) lines.push(`… ${issues.length - limit} more issue(s) omitted.`)
  return { report: lines.join('\n'), issues: issues.slice(0, MAX_ISSUES) }
}

export function auditProject(args) {
  const projectDir = resolveProjectDir(args.project_dir)
  const mainPath = detectMain(projectDir, args.main_file)
  const result = auditSource(readText(mainPath), mainPath, projectDir, args)
  const formatted = formatAuditReport(mainPath, result)
  return {
    ok: !result.issues.some(issue => issue.severity === 'error'),
    report: formatted.report,
    issues: formatted.issues,
    metrics: Object.entries(result.metrics).map(([key, value]) => `${key}: ${value}`),
  }
}

function runStage(command, args, cwd, timeout) {
  const started = Date.now()
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true })
  return {
    status: result.status,
    error: result.error ? String(result.error.message || result.error) : '',
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    duration_ms: Date.now() - started,
  }
}

function lastLines(text, count = 18) {
  return text.trim().split(/\r?\n/).slice(-count).join('\n')
}

function parseLatexLog(log) {
  const lines = log.split(/\r?\n/)
  const errors = lines.filter(line => /^!/.test(line) || /^.{1,240}:\d+: /.test(line) && /error|undefined|fatal/i.test(line))
  const undefinedRefs = lines.filter(line => /undefined (?:references?|citations?)|(?:Reference|Citation).*undefined/i.test(line))
  const overfull = lines.filter(line => /Overfull \\[hv]box/.test(line))
  const pageMatch = log.match(/Output written on .*?\((\d+) pages?/)
  return { errors: [...new Set(errors)], undefinedRefs: [...new Set(undefinedRefs)], overfull: [...new Set(overfull)], pages: pageMatch ? Number(pageMatch[1]) : null }
}

export function buildProject(args) {
  const projectDir = resolveProjectDir(args.project_dir)
  const mainPath = detectMain(projectDir, args.main_file)
  const cwd = path.dirname(mainPath)
  const base = path.basename(mainPath, '.tex')
  const engine = args.engine === 'xelatex' ? 'xelatex' : 'pdflatex'
  const timeout = Math.max(1000, Math.min(900000, Number(args.timeout_ms) || 180000))
  const latexArgs = ['-interaction=nonstopmode', '-halt-on-error', '-file-line-error', path.basename(mainPath)]
  const profile = [
    ['pdf-1', engine, latexArgs],
    ['bibtex', 'bibtex', [base]],
    ['pdf-2', engine, latexArgs],
    ['pdf-3', engine, latexArgs],
  ]
  const stages = []
  let failed = null
  for (const [label, command, commandArgs] of profile) {
    const stage = runStage(command, commandArgs, cwd, timeout)
    stages.push({ label, command, status: stage.status, duration_ms: stage.duration_ms })
    if (stage.status !== 0 || stage.error) {
      failed = { label, command, ...stage }
      break
    }
  }
  if (failed) {
    const report = [
      `Paper QA build: FAIL at ${failed.label}`,
      `File: ${mainPath}`,
      `Command: ${failed.command}`,
      `Exit: ${failed.status === null ? 'null' : failed.status}${failed.error ? ` (${failed.error})` : ''}`,
      'Output tail:',
      lastLines(`${failed.stdout}\n${failed.stderr}`),
    ].join('\n')
    return { ok: false, report, issues: [{ severity: 'error', code: 'build-failed', line: 0, message: `Build failed at ${failed.label}.` }], metrics: stages.map(stage => `${stage.label}: exit ${stage.status} in ${stage.duration_ms} ms`) }
  }

  const logPath = mainPath.replace(/\.tex$/i, '.log')
  const log = readIfExists(logPath)
  const parsed = parseLatexLog(log)
  const pdfPath = mainPath.replace(/\.tex$/i, '.pdf')
  const size = existsSync(pdfPath) ? statSync(pdfPath).size : 0
  const issues = []
  for (const line of parsed.errors) addIssue(issues, 'error', 'latex-error', 0, line)
  for (const line of parsed.undefinedRefs) addIssue(issues, 'error', 'undefined-reference-or-citation', 0, line)
  for (const line of parsed.overfull) addIssue(issues, 'warning', 'overfull-box', 0, line)
  const totalMs = stages.reduce((sum, stage) => sum + stage.duration_ms, 0)
  const metrics = [
    `pages: ${parsed.pages ?? 'unknown'}`,
    `pdf_bytes: ${size}`,
    `duration_ms: ${totalMs}`,
    ...stages.map(stage => `${stage.label}: exit ${stage.status} in ${stage.duration_ms} ms`),
  ]
  const lines = [
    `Paper QA build: ${issues.some(issue => issue.severity === 'error') ? 'FAIL' : 'PASS'} via PDF-BibTeX-PDF-PDF`,
    `File: ${mainPath}`,
    ...metrics,
    '',
  ]
  if (issues.length === 0) lines.push('No LaTeX errors, undefined references/citations, or overfull boxes detected.')
  for (const issue of issues.slice(0, MAX_ISSUES)) lines.push(`[${issue.severity}] ${issue.code}: ${issue.message}`)
  if (issues.length > MAX_ISSUES) lines.push(`… ${issues.length - MAX_ISSUES} more diagnostic(s) omitted.`)
  return {
    ok: !issues.some(issue => issue.severity === 'error'),
    report: lines.join('\n'),
    issues: issues.slice(0, MAX_ISSUES),
    metrics,
  }
}

function extractBlocks(text, patterns) {
  const blocks = []
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      blocks.push({ line: lineOf(text, match.index), text: match[0], normalized: match[0].trim() })
    }
  }
  blocks.sort((a, b) => a.line - b.line)
  return blocks
}

function missingMultiset(before, after) {
  const counts = new Map()
  for (const block of after) counts.set(block.normalized, (counts.get(block.normalized) || 0) + 1)
  const missing = []
  for (const block of before) {
    const count = counts.get(block.normalized) || 0
    if (count > 0) counts.set(block.normalized, count - 1)
    else missing.push(block)
  }
  return missing
}

function sectionChunks(text) {
  const clean = stripComments(text)
  const matches = [...clean.matchAll(/\\section\{([^{}]+)\}/g)]
  const chunks = new Map()
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index
    const end = i + 1 < matches.length ? matches[i + 1].index : clean.length
    chunks.set(matches[i][1].trim(), clean.slice(start, end))
  }
  return chunks
}

export function compareFiles(args) {
  const projectDir = args.project_dir ? resolveProjectDir(args.project_dir) : process.cwd()
  const baseline = resolveProjectFile(args.baseline_file, projectDir)
  const current = resolveProjectFile(args.current_file, projectDir)
  const before = stripComments(readText(baseline))
  const after = stripComments(readText(current))
  const families = [
    { label: 'proof', code: 'missing-proof', pattern: [/\\begin\{(IEEEproof|proof|Proof)\}[\s\S]*?\\end\{\1\}/g] },
    { label: 'algorithm block', code: 'missing-algorithm', pattern: [/\\begin\{algorithmic\}(?:\[[^\]]*\])?[\s\S]*?\\end\{algorithmic\}/g] },
    { label: 'display equation', code: 'missing-display-equation', pattern: [/\\begin\{(equation|align|gather|multline|eqnarray|flalign|alignat)\*?\}[\s\S]*?\\end\{\1\*?\}/g, /\\\[[\s\S]*?\\\]/g] },
  ]
  const issues = []
  const summary = []
  let ok = true
  for (const family of families) {
    const oldBlocks = extractBlocks(before, family.pattern)
    const newBlocks = extractBlocks(after, family.pattern)
    const missing = missingMultiset(oldBlocks, newBlocks)
    summary.push(`${family.label}s: baseline ${oldBlocks.length}, current ${newBlocks.length}, missing ${missing.length}`)
    if (missing.length) {
      ok = false
      for (const block of missing.slice(0, 12)) {
        addIssue(issues, 'error', family.code, 0, `Baseline ${family.label} at line ${block.line} is absent or changed: ${snippet(block.text, 100)}`)
      }
    }
  }
  const beforeSections = sectionChunks(readText(baseline))
  const afterSections = sectionChunks(readText(current))
  const changed = []
  for (const [title, body] of afterSections) {
    const old = beforeSections.get(title)
    if (old === undefined) changed.push(`+ ${title}: new section`)
    else if (old.trim() !== body.trim()) changed.push(`~ ${title}: ${cjkCount(old)} -> ${cjkCount(body)} CJK characters (${cjkCount(body) - cjkCount(old) >= 0 ? '+' : ''}${cjkCount(body) - cjkCount(old)})`)
  }
  for (const title of beforeSections.keys()) if (!afterSections.has(title)) changed.push(`- ${title}: section removed`)
  const report = [
    `Paper QA regression: ${ok ? 'PASS' : 'FAIL'}`,
    `Baseline: ${baseline}`,
    `Current: ${current}`,
    '',
    ...summary,
    `baseline_cjk: ${cjkCount(before)}`,
    `current_cjk: ${cjkCount(after)}`,
    `cjk_delta: ${cjkCount(after) - cjkCount(before)}`,
    '',
    changed.length ? 'Changed top-level sections:' : 'No top-level section changes.',
    ...changed,
  ]
  if (issues.length) {
    report.push('', 'Missing or changed protected blocks:')
    for (const issue of issues) report.push(`[error] ${issue.code}: ${issue.message}`)
  }
  return {
    ok,
    report: report.join('\n'),
    issues: issues.slice(0, MAX_ISSUES),
    metrics: [...summary, `changed_sections: ${changed.length}`],
  }
}

function findPython() {
  const candidates = []
  if (process.env.PAPER_QA_PYTHON) candidates.push(process.env.PAPER_QA_PYTHON)
  const runtimes = path.join(os.homedir(), '.dsh', 'dsh-runtimes')
  if (existsSync(runtimes)) {
    for (const name of readdirSync(runtimes)) {
      const bundled = path.join(runtimes, name, 'dependencies', 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
      if (existsSync(bundled)) candidates.push(bundled)
    }
  }
  if (process.platform === 'win32') candidates.push('python.exe', 'python', 'python3', 'py')
  else candidates.push('python3', 'python')
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'import fitz; print(fitz.__doc__.splitlines()[0])'], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: [path.join(HERE, 'vendor'), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) },
      timeout: 15000,
      windowsHide: true,
    })
    if (probe.status === 0) return candidate
  }
  throw new Error('Layout analysis needs Python with the bundled PyMuPDF vendor package. Set PAPER_QA_PYTHON to a suitable Python executable.')
}

function runLayoutProbe(pdfPath, auxPath, texPath, options = {}) {
  const python = findPython()
  const helper = path.join(HERE, 'layout_probe.py')
  const env = { ...process.env, PYTHONPATH: [path.join(HERE, 'vendor'), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) }
  const args = [
    helper,
    '--pdf', pdfPath,
    '--aux', auxPath,
    '--tex', texPath,
    '--max-float-pages', String(options.max_float_distance_pages ?? 2),
    '--min-bottom-pt', String(options.min_bottom_blank_pt ?? 64),
    '--min-internal-pt', String(options.min_internal_gap_pt ?? 48),
  ]
  const result = spawnSync(python, args, {
    encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024, env, windowsHide: true,
  })
  if (result.status !== 0) throw new Error(`Layout probe failed: ${lastLines(result.stderr || result.stdout || String(result.error || 'unknown error'))}`)
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`Layout probe returned invalid JSON: ${error.message}`)
  }
}

function inspectLayout(args) {
  const projectDir = resolveProjectDir(args.project_dir)
  const mainPath = detectMain(projectDir, args.main_file)
  const pdfPath = mainPath.replace(/\.tex$/i, '.pdf')
  const auxPath = mainPath.replace(/\.tex$/i, '.aux')
  const logPath = mainPath.replace(/\.tex$/i, '.log')
  if (!existsSync(pdfPath)) throw new Error(`Compiled PDF not found: ${pdfPath}. Run paper_build first.`)
  const data = runLayoutProbe(pdfPath, auxPath, mainPath, args)
  const issues = data.issues.map(issue => ({
    severity: issue.severity, code: issue.code, line: 0, message: issue.message, page: issue.page,
    ...(issue.label ? { label: issue.label } : {}),
    ...(issue.column ? { column: issue.column } : {}),
    ...(typeof issue.distance === 'number' ? { distance: issue.distance } : {}),
  }))
  const log = readIfExists(logPath)
  const parsed = parseLatexLog(log)
  for (const line of parsed.overfull) {
    const lineMatch = line.match(/at lines? (\d+)/)
    addIssue(issues, 'error', 'overfull-hbox', lineMatch ? Number(lineMatch[1]) : 0, line)
  }
  for (const line of parsed.undefinedRefs) addIssue(issues, 'error', 'undefined-reference-or-citation', 0, line)
  if (statSync(mainPath).mtimeMs > statSync(pdfPath).mtimeMs + 1500) {
    addIssue(issues, 'error', 'stale-pdf', 0, `PDF is older than ${path.basename(mainPath)}. Run paper_build before layout inspection.`)
  }
  return { projectDir, mainPath, pdfPath, auxPath, logPath, data, issues }
}

function layoutIssueLine(issue) {
  if (typeof issue.line === 'number' && issue.line > 0) return issue.line
  return 0
}

function formatLayoutReport(analysis, extra = {}) {
  const issues = analysis.issues
  const errors = issues.filter(issue => issue.severity === 'error').length
  const warnings = issues.length - errors
  const data = analysis.data
  const geometry = data.column_geometry
  const lines = [
    `Paper QA layout: ${issues.length === 0 ? 'PASS' : 'FAIL'} (${errors} error(s), ${warnings} warning(s))`,
    `PDF: ${analysis.pdfPath}`,
    `pages: ${data.page_count}; layout: ${data.two_column ? 'two-column' : 'single-column'}; page size: ${data.page_width_pt} x ${data.page_height_pt} pt`,
    `column frames: left ${geometry.left_margin}–${geometry.left_column_right}; right ${geometry.right_column_left}–${geometry.right_margin} pt`,
    ...(extra.repair_applied ? [`automatic repair: ${extra.repair_actions.join('; ')}`, `backup: ${extra.backup_path}`] : []),
    ...(extra.repair_attempted && !extra.repair_applied ? ['automatic repair: no safe candidate improved the layout; source restored'] : []),
    '',
  ]
  if (issues.length === 0) lines.push('No page/column overflow, text collision, abnormal whitespace, or float-reading distance issue detected.')
  for (const issue of issues.slice(0, MAX_ISSUES)) {
    lines.push(`[${issue.severity}] ${issue.code}${issue.page ? ` p.${issue.page}` : ''}${layoutIssueLine(issue) ? ` line ${layoutIssueLine(issue)}` : ''}: ${issue.message}`)
  }
  if (issues.length > MAX_ISSUES) lines.push(`… ${issues.length - MAX_ISSUES} more diagnostic(s) omitted.`)
  if (data.float_distances?.length) {
    lines.push('', 'Float distance from first reference:')
    for (const item of data.float_distances) {
      lines.push(`- ${item.label} (${item.number}): float p.${item.float_page}, first reference p.${item.reference_page}, ${item.distance_pages >= 0 ? '+' : ''}${item.distance_pages} page(s)${item.too_far ? '  [TOO FAR]' : ''}`)
    }
  }
  if (issues.some(issue => ['text-overlap', 'graphics-text-overlap'].includes(issue.code))) {
    lines.push('', 'Text/drawing collision is treated as a manual layout decision: do not move or shrink a float blindly; inspect the cited page and repair the source block first.')
  }
  if (issues.some(issue => issue.code === 'overfull-hbox')) {
    lines.push('', 'An overfull formula cannot be made safe by global compression. If automatic emergency stretching does not remove it, break the display with split/multline/align or shorten the offending expression.')
  }
  return lines.join('\n')
}

export function layoutCheck(args) {
  const analysis = inspectLayout(args)
  const report = formatLayoutReport(analysis)
  return {
    ok: analysis.issues.length === 0,
    report,
    issues: analysis.issues.slice(0, MAX_ISSUES).map(issue => ({ ...issue, line: layoutIssueLine(issue) })),
    metrics: [
      `pages: ${analysis.data.page_count}`,
      `layout: ${analysis.data.two_column ? 'two-column' : 'single-column'}`,
      `issues: ${analysis.issues.length}`,
      `whitespace_events: ${analysis.data.whitespace_events.length}`,
      `float_distances: ${analysis.data.float_distances.length}`,
    ],
  }
}

function findFloats(source) {
  const result = []
  const re = /\\begin\{(figure\*?|table\*?)\}(?:\[([^\]]*)\])?[\s\S]*?\\end\{\1\}/g
  for (const match of source.matchAll(re)) {
    const label = match[0].match(/\\label\{([^}]+)\}/)
    if (!label) continue
    result.push({
      env: match[1], label: label[1], spec: match[2] ?? '', start: match.index,
      text: match[0], opening: match[0].slice(0, match[0].indexOf('}', 7) + 1),
    })
  }
  return result
}

function replaceFloatPlacement(source, label, spec) {
  const floats = findFloats(source)
  const target = floats.find(item => item.label === label)
  if (!target) return null
  const original = `\\begin{${target.env}}${target.spec ? `[${target.spec}]` : ''}`
  const replacement = `\\begin{${target.env}}[${spec}]`
  if (original === replacement) return null
  const at = source.indexOf(original, target.start)
  if (at < 0) return null
  return source.slice(0, at) + replacement + source.slice(at + original.length)
}

function layoutPenalty(analysis) {
  const critical = analysis.issues.filter(issue => issue.severity === 'error').length
  const distance = analysis.data.float_distances.reduce((sum, item) => sum + Math.max(0, Math.abs(item.distance_pages) - (analysis.maxFloat ?? 2)), 0)
  const whitespace = analysis.data.whitespace_events.reduce((sum, item) => sum + Math.max(0, Number(item.excess_pt) || 0), 0)
  return { critical, distance, whitespace, score: critical * 1e6 + distance * 1e5 + whitespace + analysis.data.page_count * 0.01 }
}

function candidateEdits(source, analysis, args) {
  const candidates = []
  const seen = new Set()
  const add = (id, description, text) => {
    if (!text || seen.has(id) || text === source) return
    seen.add(id)
    candidates.push({ id, description, text })
  }
  if (analysis.issues.some(issue => issue.code === 'overfull-hbox') && !/\\emergencystretch\b/.test(source)) {
    const marker = '\\begin{document}'
    const at = source.indexOf(marker)
    if (at >= 0) add('emergency-stretch', 'insert \\setlength{\\emergencystretch}{2em}', source.slice(0, at) + '\\setlength{\\emergencystretch}{2em}\n' + source.slice(at))
  }
  if (analysis.data.whitespace_events.length) {
    let cursor = 0
    let index = 0
    while (true) {
      const at = source.indexOf('\\FloatBarrier', cursor)
      if (at < 0 || index >= 4) break
      let end = at + '\\FloatBarrier'.length
      if (source[end] === '\r') end++
      if (source[end] === '\n') end++
      add(`remove-floatbarrier-${index}`, 'remove \\FloatBarrier that can strand a column before a later heading', source.slice(0, at) + source.slice(end))
      cursor = at + '\\FloatBarrier'.length
      index++
    }
  }
  for (const issue of analysis.issues.filter(item => item.code === 'float-reference-distance')) {
    const label = issue.label
    const float = findFloats(source).find(item => item.label === label)
    if (!float) continue
    const spec = float.env.endsWith('*') ? '!tbp' : '!htbp'
    const text = replaceFloatPlacement(source, label, spec)
    if (text) add(`placement-${label}`, `make float ${label} placement more responsive (${spec})`, text)
  }
  return candidates
}

export function layoutRepair(args) {
  let analysis = inspectLayout(args)
  if (analysis.issues.length === 0) {
    return { ok: true, report: formatLayoutReport(analysis), issues: [], metrics: ['pages: ' + analysis.data.page_count, 'repair_applied: false'] }
  }
  const originalSource = readText(analysis.mainPath)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = path.join(analysis.projectDir, '.paper-qa', 'backups', stamp)
  mkdirSync(backupDir, { recursive: true })
  const backupPath = path.join(backupDir, path.basename(analysis.mainPath))
  writeFileSync(backupPath, originalSource, 'utf8')
  const maxFloat = Number(args.max_float_distance_pages ?? 2)
  const engine = args.engine === 'xelatex' ? 'xelatex' : 'pdflatex'
  let currentSource = originalSource
  let finalAnalysis = analysis
  const applied = []
  let attempted = false

  for (let round = 0; round < 2; round++) {
    const candidates = candidateEdits(currentSource, finalAnalysis, args)
    if (candidates.length === 0) break
    const oldScore = layoutPenalty({ ...finalAnalysis, maxFloat })
    const oldCriticalCodes = new Set(finalAnalysis.issues.filter(item => item.severity === 'error').map(item => item.code))
    let accepted = null
    let bestScore = null
    for (const candidate of candidates.slice(0, 8)) {
      attempted = true
      writeFileSync(finalAnalysis.mainPath, candidate.text, 'utf8')
      const build = buildProject({ project_dir: args.project_dir, main_file: args.main_file, engine, timeout_ms: args.timeout_ms ?? 180000 })
      if (!build.ok) continue
      let trial
      try {
        trial = inspectLayout({ ...args, engine })
      } catch {
        continue
      }
      const score = layoutPenalty({ ...trial, maxFloat })
      const newCriticalCodes = new Set(trial.issues.filter(item => item.severity === 'error').map(item => item.code))
      const noNewCriticalKind = [...newCriticalCodes].every(code => oldCriticalCodes.has(code))
      const pagesAllowed = oldScore.critical > 0 || trial.data.page_count <= finalAnalysis.data.page_count
      if (score.score < oldScore.score - 0.5 && score.critical <= oldScore.critical
          && score.distance <= oldScore.distance + 1e-9 && noNewCriticalKind && pagesAllowed) {
        if (!bestScore || score.score < bestScore.score) {
          bestScore = score
          accepted = { candidate, ...trial }
        }
      }
    }
    if (!accepted) break
    currentSource = accepted.candidate.text
    finalAnalysis = accepted
    applied.push(accepted.candidate.description)
  }

  if (applied.length === 0) {
    writeFileSync(analysis.mainPath, originalSource, 'utf8')
    buildProject({ project_dir: args.project_dir, main_file: args.main_file, engine, timeout_ms: args.timeout_ms ?? 180000 })
    finalAnalysis = inspectLayout({ ...args, engine })
    return {
      ok: false,
      report: formatLayoutReport(finalAnalysis, { repair_attempted: attempted }),
      issues: finalAnalysis.issues.slice(0, MAX_ISSUES).map(issue => ({ ...issue, line: layoutIssueLine(issue) })),
      metrics: ['pages: ' + finalAnalysis.data.page_count, 'repair_applied: false', 'backup: ' + backupPath],
    }
  }

  writeFileSync(path.join(backupDir, 'repair.json'), JSON.stringify({ actions: applied, backup: backupPath }, null, 2), 'utf8')
  return {
    ok: finalAnalysis.issues.length === 0,
    report: formatLayoutReport(finalAnalysis, { repair_applied: true, repair_actions: applied, backup_path: backupPath }),
    issues: finalAnalysis.issues.slice(0, MAX_ISSUES).map(issue => ({ ...issue, line: layoutIssueLine(issue) })),
    metrics: [
      `pages: ${finalAnalysis.data.page_count}`,
      'repair_applied: true',
      ...applied.map(item => `action: ${item}`),
      `backup: ${backupPath}`,
    ],
  }
}

const outputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'report', 'issues', 'metrics'],
  properties: {
    ok: { type: 'boolean' },
    report: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'code', 'line', 'message'],
        properties: {
          severity: { type: 'string', enum: ['error', 'warning'] },
          code: { type: 'string' },
          line: { type: 'integer' },
          message: { type: 'string' },
          page: { type: 'integer' },
          label: { type: 'string' },
          column: { type: 'string' },
          distance: { type: 'integer' },
        },
      },
    },
    metrics: { type: 'array', items: { type: 'string' } },
  },
}

function output(report) {
  return {
    schema: outputSchema,
    render: (_args, value) => [{ type: 'text', text: value.report }],
  }
}

function definition(name, description, properties, required, execute, options = {}) {
  return {
    name,
    description,
    host: 'independent',
    parameters: { type: 'object', additionalProperties: false, properties, required },
    output: output(),
    execute,
    ...options,
  }
}

export function apply(ctx) {
  ctx.tools.register(definition(
    'paper_audit',
    'Audit a local LaTeX manuscript without editing it. Checks for Chinese text inside math, and optionally inside figures/tables/algorithm pseudocode; leftover colored-outline or draft markers; unresolved refs/citations; duplicate labels; missing graphics/inputs; unbalanced braces and environments; and reports structural counts.',
    {
      project_dir: { type: 'string', description: 'Project directory containing the manuscript and figures.' },
      main_file: { type: 'string', description: 'Main .tex file, absolute or relative to project_dir. If omitted, auto-detects main.tex/paper.tex/manuscript.tex/myself.tex or the largest .tex file.' },
      require_english_floats: { type: 'boolean', description: 'Require figures, tables and algorithm environments to contain no Chinese characters. Defaults to true for the English-float submission workflow.', default: true },
    },
    ['project_dir'],
    async args => auditProject(args),
    { timeoutMs: 60000, isConcurrencySafe: () => true },
  ))

  ctx.tools.register(definition(
    'paper_build',
    'Build a local LaTeX manuscript with the exact PDF -> BibTeX -> PDF -> PDF sequence and summarize the final log. Writes ordinary LaTeX build artifacts and regenerates the PDF. Refuses to leave project_dir.',
    {
      project_dir: { type: 'string', description: 'Project directory containing the manuscript.' },
      main_file: { type: 'string', description: 'Main .tex file, absolute or relative to project_dir. If omitted, auto-detects a conventional main file.' },
      engine: { type: 'string', enum: ['pdflatex', 'xelatex'], description: 'TeX engine for the three PDF passes; BibTeX is always the second pass. Defaults to pdflatex.', default: 'pdflatex' },
      timeout_ms: { type: 'integer', description: 'Per-pass timeout in milliseconds (1000 to 900000). Defaults to 180000.', default: 180000 },
    },
    ['project_dir'],
    async args => buildProject(args),
    { timeoutMs: 3600000, isConcurrencySafe: () => false },
  ))

  ctx.tools.register(definition(
    'paper_compare',
    'Compare a baseline and revised LaTeX manuscript without editing either. Checks whether every baseline proof, algorithm block and display equation is still present, then reports changed top-level sections with CJK-size deltas. Useful for proving that a revision only changed the intended argument.',
    {
      project_dir: { type: 'string', description: 'Project directory used to resolve relative baseline_file/current_file paths. Defaults to the host working directory.' },
      baseline_file: { type: 'string', description: 'Earlier .tex file, absolute or relative to project_dir.' },
      current_file: { type: 'string', description: 'Current .tex file, absolute or relative to project_dir.' },
    },
    ['baseline_file', 'current_file'],
    async args => compareFiles(args),
    { timeoutMs: 60000, isConcurrencySafe: () => true },
  ))

  ctx.tools.register(definition(
    'paper_layout',
    'Inspect the compiled PDF for page/column text overflow, overfull formulas reported by LaTeX, text or drawing/image overlaps, large layout whitespace, and floats too far from their first reference. In check mode it is read-only. In repair mode it backs up the main source, tries only conservative reversible layout edits (float-placement permission, removing a stranded FloatBarrier, emergency text stretching), rebuilds, and keeps a change only when the measured layout improves without new critical issues or broken float readability.',
    {
      project_dir: { type: 'string', description: 'Project directory containing the source and compiled PDF.' },
      main_file: { type: 'string', description: 'Main .tex file, absolute or relative to project_dir. If omitted, auto-detects a conventional main file.' },
      mode: { type: 'string', enum: ['check', 'repair'], description: 'check reads the existing PDF only. repair backs up the source, tries conservative edits, rebuilds with PDF-BibTeX-PDF-PDF, and accepts only a measured improvement. Defaults to check.', default: 'check' },
      max_float_distance_pages: { type: 'integer', description: 'Maximum allowed page distance between a labelled figure/table and its first hyperlinked reference. Defaults to 2.', default: 2 },
      min_bottom_blank_pt: { type: 'integer', description: 'Report per-column bottom whitespace larger than this many points on non-final pages. Defaults to 64.', default: 64 },
      min_internal_gap_pt: { type: 'integer', description: 'Report entirely blank horizontal bands larger than this many points inside a column. Defaults to 48.', default: 48 },
      engine: { type: 'string', enum: ['pdflatex', 'xelatex'], description: 'Engine used by repair-mode rebuilds. Defaults to pdflatex.', default: 'pdflatex' },
      timeout_ms: { type: 'integer', description: 'Per-pass timeout for repair-mode builds. Defaults to 180000.', default: 180000 },
    },
    ['project_dir'],
    async args => args.mode === 'repair' ? layoutRepair(args) : layoutCheck(args),
    { timeoutMs: 3600000, isConcurrencySafe: () => false },
  ))
}
