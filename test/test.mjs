import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { auditProject, compareFiles } from '../index.js'

const dir = mkdtempSync(path.join(os.tmpdir(), 'paper-qa-test-'))
try {
  writeFileSync(path.join(dir, 'refs.bib'), '@article{known, title={Known}}\n')
  writeFileSync(path.join(dir, 'main.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    '正文 $x=目标$。',
    '\\begin{figure}\\caption{中文图题}\\label{fig:a}\\end{figure}',
    '\\ref{fig:missing} \\cite{known,missingkey} \\textcolor{red}{x}',
    '\\end{document}',
  ].join('\n'))
  const bad = auditProject({ project_dir: dir })
  assert.equal(bad.ok, false)
  const codes = new Set(bad.issues.map(issue => issue.code))
  for (const code of ['chinese-in-math', 'chinese-in-english-float', 'undefined-reference', 'undefined-citation', 'color-markup']) {
    assert.equal(codes.has(code), true, `expected ${code}`)
  }

  writeFileSync(path.join(dir, 'clean.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    '正文与 $x=1$。',
    '\\begin{figure}\\caption{English caption}\\label{fig:a}\\end{figure}',
    '\\ref{fig:a} \\cite{known}',
    '\\end{document}',
  ].join('\n'))
  const good = auditProject({ project_dir: dir, main_file: 'clean.tex' })
  assert.equal(good.ok, true, good.report)

  const base = [
    '\\section{方法}',
    '\\begin{equation}x=1\\label{eq:x}\\end{equation}',
    '\\begin{IEEEproof}proof body\\end{IEEEproof}',
    '\\begin{algorithmic}[1]\\STATE do work\\end{algorithmic}',
  ].join('\n')
  const revised = base.replace('\\section{方法}', '\\section{方法}\\par Revised explanation.')
  writeFileSync(path.join(dir, 'before.tex'), base)
  writeFileSync(path.join(dir, 'after.tex'), revised)
  const same = compareFiles({ project_dir: dir, baseline_file: 'before.tex', current_file: 'after.tex' })
  assert.equal(same.ok, true, same.report)
  writeFileSync(path.join(dir, 'lost.tex'), revised.replace(/\\begin\{IEEEproof\}.*?\\end\{IEEEproof\}/s, ''))
  const lost = compareFiles({ project_dir: dir, baseline_file: 'before.tex', current_file: 'lost.tex' })
  assert.equal(lost.ok, false)
  assert.equal(lost.issues.some(issue => issue.code === 'missing-proof'), true)
  console.log('paper-qa tests passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
