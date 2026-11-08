#!/usr/bin/env node
/**
 * 依赖边界检查
 *
 * 扫描 package.json 与源码 import 说明符，按工程基线 §6.3 的六条规则报告违规。
 * 只做静态匹配，不解析类型；测试文件与声明文件不参与检查。
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const violations = [];

const IMPORT_RE =
  /(?:^|\n)[ \t]*(import|export)\s+(type\s+)?([\s\S]*?)from\s+['"]([^'"]+)['"]/g;
const SIDE_EFFECT_RE = /(?:^|\n)[ \t]*import\s+['"]([^'"]+)['"]/g;

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const p = join(dir, entry.name);
    // 符号链接可能形成环（workspace 的 examples/node_modules），一律不跟随
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(p, out);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|testkit)\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(p);
    }
  }
  return out;
}

function importsOf(file) {
  const text = readFileSync(file, 'utf8');
  const list = [];
  for (const m of text.matchAll(IMPORT_RE)) {
    const line = text.slice(0, m.index).split('\n').length;
    list.push({ line, kind: m[2] ? 'type' : 'value', specifier: m[4] });
  }
  for (const m of text.matchAll(SIDE_EFFECT_RE)) {
    const line = text.slice(0, m.index).split('\n').length;
    list.push({ line, kind: 'value', specifier: m[1] });
  }
  return list;
}

function add(rule, file, line, message) {
  violations.push({ rule, file: file.slice(root.length + 1), line, message });
}

function isHostDep(spec) {
  return (
    spec === 'electron' ||
    spec === 'react' ||
    spec === 'react-dom' ||
    spec === 'node:fs' ||
    spec.startsWith('node:fs/') ||
    spec === 'node:child_process'
  );
}

// 规则 1：agent-core 的 dependencies 不得出现宿主/终端依赖
{
  const manifest = JSON.parse(
    readFileSync(join(root, 'packages/agent-core/package.json'), 'utf8'),
  );
  for (const dep of ['electron', 'react', '@code-agent/contracts']) {
    if (manifest.dependencies?.[dep]) {
      add(1, 'packages/agent-core/package.json', 0, `dependencies 不得包含 ${dep}`);
    }
  }
}

// 规则 2：agent-core 源码不得 import 宿主依赖（tools 是唯一 IO 边界）
for (const file of walk(join(root, 'packages/agent-core/src'))) {
  const rel = file.slice(root.length + 1);
  const inTools = rel.startsWith('packages/agent-core/src/tools/');
  const isMock = rel === 'packages/agent-core/src/llm/MockProvider.ts';
  for (const { line, specifier } of importsOf(file)) {
    if (specifier === '@code-agent/contracts') {
      add(2, file, line, `agent-core 不得依赖 contracts（${specifier}）`);
      continue;
    }
    if (!isHostDep(specifier)) continue;
    if (inTools) continue; // 工具层是文件系统与子进程的唯一出口
    if (isMock && specifier === 'node:fs') continue; // 开发用剧本加载
    add(2, file, line, `agent-core 非工具层不得 import ${specifier}`);
  }
}

// 规则 3：web 领域层不得依赖 React / infrastructure / rpc 实现
for (const file of walk(join(root, 'packages/web/src/domain'))) {
  for (const { line, specifier } of importsOf(file)) {
    if (specifier === 'react' || specifier.startsWith('react/')) {
      add(3, file, line, `domain 不得 import ${specifier}`);
    } else if (
      specifier.includes('/infrastructure/') ||
      specifier.startsWith('infrastructure/') ||
      specifier.startsWith('@code-agent/rpc')
    ) {
      add(3, file, line, `domain 不得 import ${specifier}`);
    }
  }
}

// 规则 4：electron-main 的 rpc/services 不得 import domain 内部实现
for (const file of walk(join(root, 'packages/electron-main/src/rpc/services'))) {
  for (const { line, specifier } of importsOf(file)) {
    if (!specifier.startsWith('@') && /(^|\/)domain(\/|$)/.test(specifier)) {
      add(4, file, line, `rpc/services 不得 import ${specifier}`);
    }
  }
}

// 规则 5：禁止 deep import 包内 src
for (const base of ['packages', 'libs']) {
  for (const file of walk(join(root, base))) {
    for (const { line, specifier } of importsOf(file)) {
      if (/^@code-agent\/[^/]+\/src\//.test(specifier)) {
        add(5, file, line, `禁止 deep import：${specifier}`);
      }
    }
  }
}

// 规则 6：web 的 domain / application 对 contracts 只允许类型导入
for (const sub of ['domain', 'application']) {
  for (const file of walk(join(root, 'packages/web/src', sub))) {
    for (const { line, kind, specifier } of importsOf(file)) {
      if (specifier === '@code-agent/contracts' && kind !== 'type') {
        add(6, file, line, 'domain/application 只能 import type @code-agent/contracts');
      }
    }
  }
}

if (violations.length === 0) {
  console.log('依赖边界检查通过（6 条规则）');
  process.exit(0);
}

console.error(`依赖边界检查失败：${violations.length} 处违规\n`);
for (const v of violations) {
  console.error(`  [规则 ${v.rule}] ${v.file}:${v.line}  ${v.message}`);
}
process.exit(1);
