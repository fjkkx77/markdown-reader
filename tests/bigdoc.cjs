// 大文档渲染测试（2026-10-30）：
//   ① 分块渲染出来的阅读页 HTML 必须跟旧版（一次整篇渲染）逐字相同；
//   ② 分块的文档，渲染期间主线程最长的一次任务要短（不再整段卡死）；
//   ③ 夹带的脚本、onerror 不执行。
// 用法：
//   MDR_PROXY=http://127.0.0.1:8800 node tests/bigdoc.cjs
//   MDR_BASE=<提交>        拿来对比的旧版（默认 3fd2505：分块渲染之前的最后一版）
//   MDR_BIGDOC_EXTRA=a.md;b.md   额外加几份真实文档一起比（不进仓库）
//   MDR_BIGDOC_ONLY=1      只测新版的用时，不比旧版（旧版大文档要跑很久）
const path = require('path'), http = require('http'), fs = require('fs'), os = require('os');
const { execSync } = require('child_process');
const { open, sleep } = require('./lib/cdp.cjs');
const ROOT = path.resolve(__dirname, '..');
const BASE_REF = process.env.MDR_BASE || '3fd2505';
const MAX_TASK_MS = 400;   // 分块的文档：渲染期间最长一次主线程任务的上限（旧版同样的文档是几秒到十几秒）

// ---------- 语料：故意把各种「切开就会出错」的结构反复堆满 ----------
function corpus() {
    const docs = {};
    const unit = (i) => `
# 第 ${i} 章 同名标题

同名标题

## 小节

段落一，带**加粗**、*斜体*、\`行内代码\`、裸链接 https://example.com/a?b=${i}（中文括号）后面的字。
这是同一段的第二行（breaks: true 时是换行）。

段落二，引用式链接 [示例][ref-a] 和 [另一个][ref-b]。$E = mc^2$ 行内公式，金额 $5 和 $10 不是公式。

<details>
<summary>点开第 ${i} 个</summary>

details 里隔着空行写的 markdown：

- 列表一
- 列表二

| 表头A | 表头B |
|---|---|
| 1 | 2 |

</details>

<div align="center">
<b>居中 ${i}</b>
</div>

1. 有序一
2. 有序二

3. 松散的第三项

   带缩进的段落

- [ ] 任务未完成
- [x] 任务完成
  - 嵌套一
  - 嵌套二

\`\`\`js
function f${i}() {

  return ${i};   // 代码块里有空行
}
\`\`\`

> 引用第一段
>
> 引用第二段 $x^2$

> [!NOTE]
> 提示块 ${i}

$$

\\int_0^1 x^${i % 5} dx

$$

$$
a + b = c
$$

设 $a$, $b$ 都是实数，\\(\\alpha\\) 和 \\[\\beta\\]。

Setext 标题 ${i}
---

***

<!-- 注释 ${i} -->

![图](data:image/gif;base64,R0lGODlhAQABAAAAACw=) 尾巴

| 列1 | 列2 | 列3 |
|:--|:-:|--:|
| a${i} | b | c |
| d | e | f |
`;
    let s = '---\ntitle: 前言\n---\n\n';
    for (let i = 0; s.length < 400 * 1024; i++) s += unit(i);
    docs['mixed'] = s + '\n[ref-a]: https://example.com/a "标题A"\n[ref-b]: <https://example.com/b>\n';
    // 全文没有空行
    let t = '';
    for (let i = 0; t.length < 200 * 1024; i++) t += `# 标题${i}\n第${i}段文字，没有空行。$$ 不是公式\n`;
    docs['noblank'] = t;
    // 公式很多
    let u = '';
    for (let i = 0; u.length < 120 * 1024; i++) u += `第 ${i} 题：求 $\\frac{${i}}{2}$。\n\n$$\n\\sum_{k=1}^{${i}} k\n$$\n\n$$\n\nx_${i}\n\n$$\n\n`;
    docs['math'] = u;
    // 链接定义写在引用块里（应当不切）、紧跟在段落后面的「假定义」
    let r = '';
    for (let i = 0; r.length < 120 * 1024; i++) r += `段落${i} 见 [甲][r1] 和 [乙][r2]。\n[r9]: https://x.com/${i} 这行接在段落后面不是定义\n\n> 引用\n\n- 列表 ${i}\n\n`;
    docs['ref-nested'] = r + '> [r2]: https://b.com\n\n[r1]: https://a.com\n';
    // 同名定义写很多次（第一个算数）、带空格和引号的地址与标题
    let q = '';
    for (let i = 0; q.length < 120 * 1024; i++) q += `第${i}段 [甲][r1] [丙][R3]\n\n[r1]: https://a.com/${i}\n`;
    q += '[R3]: <https://c.com/x y> "标 \\"题"\n';
    docs['ref-dup'] = q + '尾段 [甲][r1]\n';
    docs['ref-unclosed-fence'] = q + '```\n没闭合的代码块\n';
    // 各种「放在一段开头会被 HTML 解析器挪走」的标签，以及 XSS
    const tags = ['<!-- 注释 -->', '<meta name="x" content="y">', '<link rel="stylesheet" href="https://e.com/a.css">', '<title>标题标签</title>',
        '<base href="https://evil.example/">', '<style>body{display:none}</style>', '<script>window.__pwn=1</script>',
        '<img src=x onerror="window.__pwn=2">', '<noscript>ns</noscript>', '<template>t</template>', '<table><tr><td>裸表格</td></tr></table>', '<tr><td>孤立行</td></tr>'];
    let h = '';
    for (let i = 0; h.length < 150 * 1024; i++) h += `${tags[i % tags.length]}\n\n段落 ${i} 一些文字一些文字一些文字。\n\n`;
    docs['html-start'] = h;
    // 小文档：不切，走原来的路
    docs['small'] = '# 小\n\n一段 [x][y]\n\n[y]: https://y.com\n';
    for (const f of (process.env.MDR_BIGDOC_EXTRA || '').split(';').filter(Boolean)) docs['extra:' + path.basename(f)] = fs.readFileSync(f, 'utf8');
    return docs;
}

function serve(root, docs) {
    return new Promise(res => {
        const srv = http.createServer((q, s) => {
            const rel = decodeURIComponent(new URL(q.url, 'http://x').pathname);
            if (rel.startsWith('/__doc/')) {
                const d = docs[rel.slice(7)];
                if (d == null) { s.writeHead(404); return s.end(); }
                s.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return s.end(d);
            }
            if (rel !== '/' && rel !== '/index.html') { s.writeHead(404); return s.end(); }
            s.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); s.end(fs.readFileSync(path.join(root, 'index.html')));
        }).listen(0, '127.0.0.1', () => res(srv));
    });
}

async function renderAll(root, docs) {
    const srv = await serve(root, docs);
    const BASE = 'http://127.0.0.1:' + srv.address().port + '/';
    const c = await open(1280, 800, 1);
    await c.goto(BASE); await c.ev('localStorage.clear(); true'); await c.goto(BASE);
    for (let i = 0; i < 300; i++) { if (await c.ev("typeof switchState==='function' && !!window.mermaid && !!window.katex").catch(() => false)) break; await sleep(100); }
    await c.ev(`window.__lt=[];new PerformanceObserver(l=>l.getEntries().forEach(e=>__lt.push(Math.round(e.duration)))).observe({type:'longtask'});true`);
    const out = {};
    for (const name of Object.keys(docs)) {
        // 旧版大文档一次渲染要十几秒，超过 CDP 单次调用的等待上限：后台开跑、轮询取结果
        await c.ev(`window.__res = null; (async () => {
            const t = await (await fetch('/__doc/' + encodeURIComponent(${JSON.stringify(name)}))).text();
            document.getElementById('view-home').classList.add('hidden'); document.getElementById('view-read').classList.remove('hidden');
            __lt.length = 0; window.__pwn = undefined;
            const a = performance.now();
            await renderMarkdown(t, readerContent);
            const ms = Math.round(performance.now() - a);
            await new Promise(r => setTimeout(r, 200));
            const sp = typeof splitForChunkedRender === 'function' ? splitForChunkedRender(stripFrontMatter(t)) : null;
            window.__res = { html: readerContent.innerHTML, ms, maxTask: Math.max(0, ...__lt), pieces: sp ? sp.pieces.length : 0, pwn: window.__pwn };
        })(); true`);
        for (let k = 0; k < 2400 && !out[name]; k++) { await sleep(250); out[name] = await c.ev('window.__res').catch(() => null); }
        if (!out[name]) throw new Error('渲染超时：' + name);
    }
    // $$ 块公式 start() 的新旧写法随机对比（只在新版页面里跑：旧写法照抄在下面）
    const fuzz = docs.__fuzz ? null : await c.ev(`(() => {
        if (typeof mathBlockExtension === 'undefined' || !mathBlockExtension.start.toString().includes('BLANK_AFTER')) return null;
        const oldStart = function (src) {   // 3fd2505 版原文
            const re = /(?:^|\\n)[ \\t]*\\$\\$[ \\t]*\\n[ \\t]*\\n/g;
            let m;
            while ((m = re.exec(src))) {
                const at = m.index + m[0].indexOf('$$');
                re.lastIndex = m.index + 1;
                const parts = src.slice(0, at).split(/\\n[ \\t]*\\n/);
                let n = (parts[parts.length - 1].match(/\\$\\$/g) || []).length;
                if (parts.length === 1 && /^\\$(?!\\$)/.test(src)) n++;
                if (n % 2 === 1) continue;
                if (matchMathBlock(src.slice(at))) return at;
            }
            return -1;
        };
        const oldExt = Object.assign({}, mathBlockExtension, { start: oldStart });
        const mOld = new marked.Marked({ gfm: true, breaks: true }, { extensions: [oldExt, mathExtension] });
        const mNew = new marked.Marked({ gfm: true, breaks: true }, { extensions: [mathBlockExtension, mathExtension] });
        const pool = ['$$', '$$', '$$', '', '', '', '  ', 'x = 1', 'a', '$', '$$ a $$', '> $$', '>', '> x', '- $$', '- item', '  $$', '    $$', '1. y',
            '文字 $5 和 $10', '\\\\[', '\\\\]', '# h', '\`\`\`', '---', '$$x$$', 'b $$', '$$ c', '<div>', '</div>', '| a | b |', '|---|---|', '\\t$$\\t'];
        let seed = 12345; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        let bad = 0, firstBad = null;
        for (let k = 0; k < 3000; k++) {
            const lines = []; const len = 2 + rnd(14);
            for (let i = 0; i < len; i++) lines.push(pool[rnd(pool.length)]);
            const s = lines.join('\\n') + (rnd(2) ? '\\n' : '');
            const a = mOld.parse(s), b = mNew.parse(s);
            if (a !== b) { bad++; if (!firstBad) firstBad = { s, a, b }; }
        }
        return { bad, firstBad };
    })()`);
    // 从编辑页回到阅读页（同一篇，分块渲染）：①渲染还没完就回到原位、之后不再挪 ②渲染中人自己滑了，渲染完不拽他
    let editBack = null;
    if (await c.ev("typeof renderChunked === 'function'")) {
        await c.ev(`window.__eb = null; (async () => {
            const t = await (await fetch('/__doc/mixed')).text();
            localStorage.setItem('md-pro-db', JSON.stringify({ folders: [{ id: 'root', name: '默认文件夹', isOpen: true }], files: [{ id: 'big1', title: '大文档', content: t, timestamp: Date.now(), isPinned: false, folderId: 'root' }] }));
            const waitToc = async () => { for (let k = 0; k < 600 && !document.querySelector('#toc-content .toc-link'); k++) await new Promise(r => setTimeout(r, 50)); };
            await openDoc('big1'); await waitToc();
            const res = {};
            for (const userScrolls of [false, true]) {
                vRead.scrollTop = 30000; await new Promise(r => setTimeout(r, 300));
                const want = vRead.scrollTop;
                await switchState('edit');
                const p = switchState('read');
                let reachedWhileRendering = false;
                if (userScrolls) { await new Promise(r => setTimeout(r, 0)); vRead.scrollTop = 0; await new Promise(r => setTimeout(r, 120)); vRead.scrollTop = 400; }
                const watch = setInterval(() => { if (!document.querySelector('#toc-content .toc-link') && Math.abs(vRead.scrollTop - want) < 2) reachedWhileRendering = true; }, 10);
                await p; clearInterval(watch);
                await new Promise(r => setTimeout(r, 300));
                res[userScrolls ? 'userScrolled' : 'plain'] = { want, end: vRead.scrollTop, reachedWhileRendering };
            }
            window.__eb = res;
        })(); true`);
        for (let k = 0; k < 1200 && !editBack; k++) { await sleep(250); editBack = await c.ev("window.__eb").catch(() => null); }
    }
    const errors = c.errors.slice();
    c.close(); srv.close();
    return { out, errors, fuzz, editBack };
}

(async () => {
    const docs = corpus();
    const B = await renderAll(ROOT, docs);
    let A = null;
    if (!process.env.MDR_BIGDOC_ONLY) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-base-' + process.pid + '-'));
        fs.writeFileSync(path.join(dir, 'index.html'), execSync(`git show ${BASE_REF}:index.html`, { cwd: ROOT, maxBuffer: 64 << 20 }));
        try { A = await renderAll(dir, docs); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
    let fail = 0;
    const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fail++; };
    for (const name of Object.keys(docs)) {
        const b = B.out[name], a = A && A.out[name];
        const info = `新 ${b.ms}ms 最长任务 ${b.maxTask}ms 切成 ${b.pieces} 片` + (a ? ` | 旧 ${a.ms}ms 最长任务 ${a.maxTask}ms` : '');
        if (a) {
            let i = 0; while (i < a.html.length && a.html[i] === b.html[i]) i++;
            check(a.html === b.html, `${name} 跟旧版逐字相同（${info}）` + (a.html === b.html ? '' :
                `\n    第 ${i} 个字起不同\n    旧：${JSON.stringify(a.html.slice(Math.max(0, i - 120), i + 120))}\n    新：${JSON.stringify(b.html.slice(Math.max(0, i - 120), i + 120))}`));
        } else console.log('     ' + name + '：' + info);
        if (b.pieces) check(b.maxTask <= MAX_TASK_MS, `${name} 分块渲染时最长一次任务 ${b.maxTask}ms ≤ ${MAX_TASK_MS}ms`);
        check(b.pwn === undefined, `${name} 里夹带的脚本没有执行`);
    }
    check(B.out['mixed'].pieces > 1 && B.out['noblank'].pieces > 1 && B.out['math'].pieces > 1 && B.out['ref-dup'].pieces > 1 && B.out['html-start'].pieces > 1, '该切的文档确实切了');
    check(B.out['ref-nested'].pieces === 0 && B.out['small'].pieces === 0, '引用块里有链接定义的、小文档不切');
    check(B.fuzz && B.fuzz.bad === 0, '$$ 块公式 start() 新旧写法 3000 份随机文档输出逐字相同' + (B.fuzz && B.fuzz.firstBad ? '\n    ' + JSON.stringify(B.fuzz.firstBad) : ''));
    const eb = B.editBack || {};
    check(eb.plain && Math.abs(eb.plain.end - eb.plain.want) < 2 && eb.plain.reachedWhileRendering,
        '从编辑页回阅读页：渲染还没完就回到原位，渲染完还在原位 ' + JSON.stringify(eb.plain));
    check(eb.userScrolled && Math.abs(eb.userScrolled.end - 400) < 2,
        '从编辑页回阅读页：渲染中人自己滑到别处，渲染完不被拽回去 ' + JSON.stringify(eb.userScrolled));
    check(B.errors.length === 0, '新版页面没有报错 ' + JSON.stringify(B.errors));
    console.log(fail ? `\n${fail} 条没过` : '\n全部通过');
    process.exit(fail ? 1 : 0);
})();
