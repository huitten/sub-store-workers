#!/usr/bin/env node
/**
 * 契约检查：Workers 侧对上游源码的「影子文件」和 `@/` 别名导入是否还能对上。
 *
 * 背景：src/ 下与上游同名的文件会整份顶替上游实现（alias 插件优先本地）。
 * 上游一旦给这些文件加导出、或上游其它文件开始 import 新名字，构建才会在
 * 打包阶段报 "No matching export"，而这时定时任务已经跑了一半。
 *
 * 这个脚本在构建之前跑，做两件事：
 *   1. 对每个影子文件，列出「上游有、本地没有」的导出（警告，提示该同步）
 *   2. 对全仓库每一条 `@/xxx` 具名导入，检查目标文件是否真的导出它（错误，直接失败）
 *
 * 用法：node scripts/check-contracts.js（在 sub-store-workers 目录、且 ../Sub-Store 存在时）
 */
const fs = require('fs');
const path = require('path');

const WORKERS_SRC = path.resolve(__dirname, '..', 'src');
const UPSTREAM_SRC = path.resolve(__dirname, '..', '..', 'Sub-Store', 'backend', 'src');

const RESET = '\x1b[0m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const GREEN = '\x1b[32m';
const DIM = '\x1b[2m';

function walkJS(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkJS(full, out);
        else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
}

const exportCache = new Map();

/** 提取一个文件的导出名集合，含 'default'，含 export * 标记 */
function getExports(file) {
    if (exportCache.has(file)) return exportCache.get(file);
    const src = fs.readFileSync(file, 'utf8');
    const names = new Set();
    let star = false;

    if (/^\s*export\s+default\b/m.test(src)) names.add('default');

    for (const m of src.matchAll(/^\s*export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm)) {
        names.add(m[1]);
    }
    for (const m of src.matchAll(/^\s*export\s+class\s+([A-Za-z_$][\w$]*)/gm)) {
        names.add(m[1]);
    }
    for (const m of src.matchAll(/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
        names.add(m[1]);
    }
    // export { a, b as c } / export { a } from './x'
    for (const m of src.matchAll(/export\s*\{([\s\S]*?)\}\s*(?:from\s*['"][^'"]+['"])?;?/g)) {
        const body = m[1];
        if (!body.trim()) continue;
        for (const part of body.split(',')) {
            const seg = part.trim();
            if (!seg) continue;
            const asMatch = seg.match(/\bas\s+([A-Za-z_$][\w$]*)$/);
            const name = asMatch ? asMatch[1] : seg.split(/\s+/).pop();
            if (name) names.add(name);
        }
    }
    for (const m of src.matchAll(/export\s*\*\s*from\s*['"][^'"]+['"]/g)) {
        star = true;
        void m;
    }
    const result = { names, star };
    exportCache.set(file, result);
    return result;
}

/** 解析一个文件里所有 `@/xxx` 导入的具名/默认绑定 */
function getAliasImports(file) {
    const src = fs.readFileSync(file, 'utf8');
    const out = [];
    // 从每条 from '@/x' 往回找最近的 import，避免跨语句误配（多行 import 也覆盖）
    const re = /from\s*['"]@\/([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src))) {
        const spec = m[1];
        const start = m.index;
        const before = src.slice(0, start);
        const importIdx = before.lastIndexOf('import');
        if (importIdx < 0) continue;
        let clause = src.slice(importIdx + 'import'.length, start);
        // 动态 import() 与跨语句的情况跳过
        if (/^\s*\(/.test(clause)) continue;
        if (clause.includes(';')) continue;
        if (/\bimport\b/.test(clause) || /\bfrom\b/.test(clause)) continue;
        clause = clause.trim().replace(/,$/, '').trim();
        if (!clause) continue;
        if (/^\*\s+as\s/.test(clause)) continue; // 命名空间导入不检查成员

        const named = [];
        let hasDefault = false;
        const braces = clause.match(/\{([\s\S]*?)\}/);
        const beforeBraces = clause.split('{')[0].replace(/,\s*$/, '').trim();
        if (beforeBraces) hasDefault = true;
        if (braces) {
            for (const part of braces[1].split(',')) {
                const seg = part.trim();
                if (!seg || seg === 'type') continue;
                const name = seg.split(/\s+as\s+/)[0].trim();
                if (name) named.push({ imported: name, raw: seg });
            }
        }
        out.push({ file, spec, named, hasDefault });
    }
    return out;
}

function resolveSpecifier(spec) {
    const candidates = [spec, `${spec}.js`, `${spec}/index.js`, `${spec}.json`];
    for (const root of [WORKERS_SRC, UPSTREAM_SRC]) {
        for (const c of candidates) {
            const p = path.join(root, c.split('/').join(path.sep));
            if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
        }
    }
    return null;
}

function main() {
    if (!fs.existsSync(UPSTREAM_SRC)) {
        console.error(`找不到上游源码：${UPSTREAM_SRC}`);
        process.exit(1);
    }

    const workersFiles = walkJS(WORKERS_SRC);
    const upstreamFiles = walkJS(UPSTREAM_SRC);

    const rel = (root, file) => path.relative(root, file).split(path.sep).join('/');

    // ---- 1. 影子文件漂移（警告）----
    const shadowDrift = [];
    for (const file of workersFiles) {
        const name = rel(WORKERS_SRC, file);
        const upstream = path.join(UPSTREAM_SRC, name.split('/').join(path.sep));
        if (!fs.existsSync(upstream)) continue;
        const localExp = getExports(file);
        const upstreamExp = getExports(upstream);
        const missing = [...upstreamExp.names].filter((n) => !localExp.names.has(n));
        if (missing.length) shadowDrift.push({ name, missing });
    }

    // ---- 2. 别名导入契约（错误）----
    const errors = [];
    for (const file of [...workersFiles, ...upstreamFiles]) {
        for (const imp of getAliasImports(file)) {
            const target = resolveSpecifier(imp.spec);
            const from = rel(
                file.startsWith(WORKERS_SRC) ? WORKERS_SRC : UPSTREAM_SRC,
                file,
            );
            if (!target) {
                errors.push(`${from} → @/${imp.spec}：找不到目标文件`);
                continue;
            }
            if (!target.endsWith('.js')) continue;
            const exp = getExports(target);
            if (exp.star) continue;
            if (imp.hasDefault && !exp.names.has('default')) {
                errors.push(
                    `${from} → @/${imp.spec}：默认导入，但 ${rel(WORKERS_SRC, target) || target} 没有 export default`,
                );
            }
            for (const { imported } of imp.named) {
                if (!exp.names.has(imported)) {
                    const where = target.startsWith(WORKERS_SRC)
                        ? `本地覆盖 ${rel(WORKERS_SRC, target)}`
                        : `上游 ${rel(UPSTREAM_SRC, target)}`;
                    errors.push(
                        `${from} → @/${imp.spec}：缺少导出 "${imported}"（${where}）`,
                    );
                }
            }
        }
    }

    if (shadowDrift.length) {
        console.log(`${YELLOW}影子文件与上游有导出差异（不阻塞构建，建议跟进）：${RESET}`);
        for (const d of shadowDrift) {
            console.log(
                `  - ${d.name}: 上游有而本地没有 → ${d.missing.join(', ')}`,
            );
        }
        console.log(
            `${DIM}  提示：本地覆盖文件会整份顶替上游实现，差异越大越容易在下次同步时爆构建错误。${RESET}\n`,
        );
    }

    if (errors.length) {
        console.error(`${RED}契约检查失败，共 ${errors.length} 处：${RESET}`);
        for (const e of errors) console.error(`  - ${e}`);
        process.exit(1);
    }

    console.log(
        `${GREEN}契约检查通过${RESET}：${workersFiles.length} 个本地文件 / ${upstreamFiles.length} 个上游文件，别名导入全部可解析。`,
    );
}

main();
