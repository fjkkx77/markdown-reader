// 大文档渲染测试（2026-10-30）：
//   ① 分块渲染出来的阅读页 HTML 必须跟旧版（一次整篇渲染）逐字相同；
//   ② 分块的文档，渲染期间主线程最长的一次任务要短（不再整段卡死）；
//   ③ 夹带的脚本、onerror 不执行。
// 用法：
//   node tests/bigdoc.cjs
//   MDR_BASE=<提交>        拿来对比的旧版（默认 3fd2505：分块渲染之前的最后一版）
//   MDR_BIGDOC_EXTRA=a.md;b.md   额外加几份真实文档一起比（不进仓库）
//   MDR_BASE_DIR=<目录>    拿来对比的旧版是一个完整目录（2026-12 起页面拆成多个文件，光有 index.html 跑不起来；3fd2505 还要连外网 CDN）
//   MDR_BIGDOC_ONLY=1      只测新版的用时，不比旧版（旧版大文档要跑很久）
const path = require('path'), http = require('http'), fs = require('fs'), os = require('os');
const { execSync } = require('child_process');
const { open, sleep } = require(process.env.MDR_PLAYWRIGHT?'./lib/pw.cjs':'./lib/cdp.cjs');
const ROOT = path.resolve(__dirname, '..');
const BASE_REF = process.env.MDR_BASE || '3fd2505';
// 机器忙、或者在慢机器上跑时，下面这些时间阈值统一乘上 MDR_PERF_SLACK（默认 1）
const SLACK = +(process.env.MDR_PERF_SLACK || 1);
const MAX_TASK_MS = 400 * SLACK;   // 分块的文档：渲染期间最长一次主线程任务的上限（旧版同样的文档是几秒到十几秒）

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
    // ---- 2026-10-31 第一轮 /code-review 查出的几种 ----
    // $$ 后面跟着含 tab 的空白行
    let tb = '';
    for (let i = 0; tb.length < 60 * 1024; i++) tb += `第${i}段\n$$\n\t\nx_${i}=1\n\n$$\n\n`;
    docs['tab-blank-math'] = tb;
    // 段落中间开的 <details>、非空元素写成 <div/>、格式标签没闭合
    let dt = '';
    for (let i = 0; dt.length < 120 * 1024; i++) {
        dt += `点这里：<details><summary>第${i}个</summary>\n\n折叠里的段落一\n\n- 折叠里的列表\n\n折叠里的段落二\n</details>\n\n外面的段落 ${i}\n\n`;
        if (i % 50 === 0) dt += `<div/>\n\n自闭合写法后面的内容 ${i}\n\n</div>\n\n`;
    }
    dt += '段落里 <b>没闭合的加粗\n\n后面的段落按 HTML 规则也是粗体\n\n';
    for (let i = 0; i < 300; i++) dt += `尾段 ${i}\n\n`;
    docs['inline-container'] = dt;
    // 开头就是尖括号自动链接 / 邮箱 / 泛型：不能因此整篇不切
    let al = '<https://example.com> 项目主页\n\n<someone@example.com> 联系\n\nList<T> 和 Map<K, V>\n\n<p>没写结束标签的段落\n\n';
    for (let i = 0; al.length < 120 * 1024; i++) al += `段落 ${i} 一些文字一些文字。\n\n`;
    docs['autolink-start'] = al;
    // 很多引用式链接定义（维基、论文转出来的常见）：切分不能变成平方级、每批不能重解析全部定义
    let md = '';
    for (let i = 0; i < 5000; i++) md += `第${i}段 引用 [链接${i}][r${i}] 和 [首页][Home]。\n\n`;
    for (let i = 0; i < 5000; i++) md += `[r${i}]: https://example.com/${i} "标题${i}"\n`;
    md += '[home]: https://example.com/\n[HOME]: https://dup.example.com/\n';
    docs['many-defs'] = md;
    // ---- 2026-10-31 第二轮 /code-review 查出的几种 ----
    // 写在引用块里的脚注定义：整篇不切，结果跟整篇一样
    let fq = '';
    for (let i = 0; fq.length < 60 * 1024; i++) fq += `第${i}段 引用脚注[^1]。\n\n`;
    docs['footnote-nested'] = fq + '> [^1]: 这是写在引用块里的注释\n';
    // 隔着空行写的内联 SVG：切口不能落在 <svg> 里面
    let sv = '';
    for (let i = 0; sv.length < 80 * 1024; i++) sv += `段落 ${i}\n\n<svg width="20" height="20">\n\n<rect width="10" height="10"/>\n\n<circle cx="5" cy="5" r="3"/>\n\n</svg>\n\n`;
    docs['svg-blank-lines'] = sv;
    // 开头附近有一个一直没闭合的 <font>：结果要跟整篇一样（性能退回整篇渲染，是已知局限）
    let ft = '第一段 <font color=red>没闭合的红字\n\n';
    for (let i = 0; ft.length < 80 * 1024; i++) ft += `后面的段落 ${i} 一些文字。\n\n`;
    docs['unclosed-font'] = ft;
    // 文档里自己写了跟探针同名的属性：不能被误删、也不能让后面全都切不开
    let pc = '';
    for (let i = 0; pc.length < 80 * 1024; i++) pc += `段落 ${i}\n\n<div data-mdr-probe-carrier>重要内容 ${i}</div>\n\n<span data-mdr-probe>x${i}</span>\n\n<mark data-mdr-probe>m${i}</mark>\n\n`;
    docs['probe-lookalike'] = pc;
    // 缩进的 $$ 开头：start() 截在行中间
    let ind = '';
    for (let i = 0; ind.length < 60 * 1024; i++) ind += `文字 ${i}\n  $$\n\nx_${i}=1\n\n$$\n\n`;
    docs['indented-math'] = ind;
    // 空白行全带 tab、几百 KB 一整段：$$ 的 start() 不能每次都量到段落末尾
    let tg = '';
    for (let i = 0; tg.length < 300 * 1024; i++) tg += `段落 ${i}\n$$\n\t\nx_${i}\n\t\n$$\n\t\n`;
    docs['tab-giant-paragraph'] = tg;
    // ---- 第三轮：代码里出现 [^…]: 不该让整篇不切 ----
    let rc = '';
    for (let i = 0; rc.length < 80 * 1024; i++) rc += `段落 ${i}，正则 \`/[^a-z]:/\` 写在行内代码里。\n\n\`\`\`js\nconst re = /[^\\s]:/g;   // ${i}\n\`\`\`\n\n`;
    docs['regex-in-code'] = rc;
    // 列表里套引用块的脚注，定义内容带空格（不是合法链接定义，只能靠行首正则认出来）
    docs['footnote-list-quote'] = fq + '1. > [^1]: 写在 列表里的 引用块里\n';
    // 小文档：不切，走原来的路
    docs['small'] = '# 小\n\n一段 [x][y]\n\n[y]: https://y.com\n';
    for (const f of (process.env.MDR_BIGDOC_EXTRA || '').split(';').filter(Boolean)) docs['extra:' + path.basename(f)] = fs.readFileSync(f, 'utf8');
    return docs;
}

function serveAsset(rel, root, s){
    const file=path.resolve(root,'.'+rel);
    if(!file.startsWith(root+path.sep)||!/^\/(?:vendor\/|[\w.-]+$)/.test(rel)){s.writeHead(403);return s.end()}
    fs.readFile(file,(error,data)=>{
        if(error){s.writeHead(404);return s.end()}
        s.writeHead(200,{'content-type':file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'application/octet-stream'});s.end(data)
    })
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
            if (rel !== '/' && rel !== '/index.html') return serveAsset(rel,root,s);
            s.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); s.end(fs.readFileSync(path.join(root, 'index.html')));
        }).listen(0, '127.0.0.1', () => res(srv));
    });
}

async function renderAll(root, docs) {
    const srv = await serve(root, docs);
    const BASE = 'http://127.0.0.1:' + srv.address().port + '/';
    const c = await open(1280, 800, 1);
    await c.goto(BASE); await c.ev('localStorage.clear(); true'); await c.goto(BASE);
    for (let i = 0; i < 300; i++) { if (await c.ev("window.libraryLoaded || (typeof switchState==='function' && !!window.mermaid && !!window.katex)").catch(() => false)) break; await sleep(100); }
    await c.ev(`window.__lt=[];new PerformanceObserver(l=>l.getEntries().forEach(e=>__lt.push(Math.round(e.duration)))).observe({type:'longtask'});true`);
    const out = {};
    for (const name of Object.keys(docs)) {
        // 旧版大文档一次渲染要十几秒，超过 CDP 单次调用的等待上限：后台开跑、轮询取结果
        await c.ev(`window.__res = null; (async () => {
            const t = await (await fetch('/__doc/' + encodeURIComponent(${JSON.stringify(name)}))).text();
            document.getElementById('view-home').classList.add('hidden'); document.getElementById('view-read').classList.remove('hidden');
            __lt.length = 0; window.__pwn = undefined; if (typeof renderChunked === 'function') renderChunked.lastStats = null;
            const a = performance.now();
            await renderMarkdown(t, readerContent);
            const ms = Math.round(performance.now() - a);
            await new Promise(r => setTimeout(r, 200));
            const s0 = performance.now();
            const sp = typeof splitForChunkedRender === 'function' ? splitForChunkedRender(stripFrontMatter(t)) : null;
            const splitMs = Math.round(performance.now() - s0);
            window.__res = { html: readerContent.innerHTML, ms, maxTask: Math.max(0, ...__lt), stats: typeof renderChunked === 'function' ? renderChunked.lastStats : null, pieces: sp ? sp.pieces.length : 0, splitMs, pwn: window.__pwn };
        })(); true`);
        for (let k = 0; k < 2400 && !out[name]; k++) { await sleep(250); out[name] = await c.ev('window.__res').catch(() => null); }
        if (!out[name]) throw new Error('渲染超时：' + name);
    }
    // $$ 块公式 start() 的新旧写法随机对比（只在新版页面里跑：旧写法照抄在下面）
    const fuzz = docs.__fuzz ? null : await c.ev(`(() => {
        if (typeof mathBlockExtension === 'undefined' || !mathBlockExtension.start.toString().includes('PARA')) return null;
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
            '文字 $5 和 $10', '\\\\[', '\\\\]', '# h', '\`\`\`', '---', '$$x$$', 'b $$', '$$ c', '<div>', '</div>', '| a | b |', '|---|---|', '\\t$$\\t', '\\t', ' \\t ', '\\t\\t'];
        let seed = 12345; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        let bad = 0, firstBad = null;
        for (let k = 0; k < 6000; k++) {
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
        // 目录在排版一开始就列出来了（render.js 的 startEarlyToc），排完的标志是它交给 generateTOC 核对过
        await c.ev("window.__tocDone = () => !!document.querySelector('#toc-content .toc-link') && !(typeof earlyToc !== 'undefined' && earlyToc); true");
        await c.ev(`window.__eb = null; (async () => {
            const t = await (await fetch('/__doc/mixed')).text();
            await mutateDB(db=>Object.assign(db,{ folders: [{ id: 'root', name: '默认文件夹', isOpen: true }], files: [{ id: 'big1', title: '大文档', content: t, timestamp: Date.now(), isPinned: false, folderId: 'root' }] }));
            const waitToc = async () => { for (let k = 0; k < 600 && !window.__tocDone(); k++) await new Promise(r => setTimeout(r, 50)); };
            await openDoc('big1'); await waitToc();
            const res = {};
            for (const userScrolls of [false, true]) {
                vRead.scrollTop = 30000; await new Promise(r => setTimeout(r, 300));
                const want = vRead.scrollTop;
                await switchState('edit');
                const p = switchState('read');
                let reachedWhileRendering = false;
                if (userScrolls) { await new Promise(r => setTimeout(r, 0)); vRead.scrollTop = 0; await new Promise(r => setTimeout(r, 120)); vRead.scrollTop = 400; }
                const watch = setInterval(() => { if (!window.__tocDone() && Math.abs(vRead.scrollTop - want) < 2) reachedWhileRendering = true; }, 10);
                await p; clearInterval(watch);
                await new Promise(r => setTimeout(r, 300));
                res[userScrolls ? 'userScrolled' : 'plain'] = { want, end: vRead.scrollTop, reachedWhileRendering };
            }
            window.__eb = res;
        })(); true`);
        for (let k = 0; k < 1200 && !editBack; k++) { await sleep(250); editBack = await c.ev("window.__eb").catch(() => null); }
    }
    // 分块渲染的随机对比：拿各种「切开就可能出错」的行随机拼成大文档，分块渲染的结果必须跟整篇一次渲染逐字相同。
    // 整篇那一边照 renderMarkdown 不分块时的步骤做（marked.parse + decorateRendered + convertMermaid）。
    let chunkFuzz = null;
    if (editBack) {
        await c.ev(`window.__cf = null; (async () => {
            const pool = ['', '', '', '', '段落文字 [链][a] 和 [b]', '第二行接着写', '# 标题', '标题二', '---', '===', '- 列表项', '  - 嵌套', '1. 有序', '3. 松散',
                '    缩进代码', '\`\`\`', '\`\`\`js', 'code()', '$$', '\\t', ' \\t ', 'x^2', '$a$ 行内', '> 引用', '>', '> [!NOTE]', '| a | b |', '|---|---|', '| 1 | 2 |',
                '<details>', '<summary>s</summary>', '</details>', '<div>', '</div>', '<div/>', '点这里：<details>', '<b>粗', '</b>', '<!-- 注释 -->', '<p>', '<https://x.com>',
                '</details>', '</details>', '</div>', '</div>', '</b>', '[a]: https://a.com', '[b]: <https://b.com> "t"', '[A]: https://dup.com', '> [c]: https://c.com', '- [d]: https://d.com', '[c][] 和 [d]', '***', '<meta name=x>', '<br>', 'Setext', '<table><tr><td>x</td></tr></table>',
                '  $$', ' $$', '<svg width=9>', '</svg>', '<rect width=3/>', '<font color=red>', '</font>', '<math>', '</math>', '<span data-mdr-probe>u</span>'];
            // mulberry32：32 位整数运算、不丢精度（第一版用 seed * 1103515245 的浮点乘法，换种子序列也一样，等于没换）
            let seed = ${+(process.env.MDR_CHUNKFUZZ_SEED || 777)} >>> 0;
            const rnd = n => { seed = (seed + 0x6D2B79F5) >>> 0; let x = seed; x = Math.imul(x ^ (x >>> 15), x | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return (((x ^ (x >>> 14)) >>> 0) % n); };
            const whole = (t) => { const d = document.createElement('div'); d.innerHTML = marked.parse(t); decorateRendered(d, new Set()); convertMermaid(d); return d.innerHTML; };
            let bad = 0, cut = 0, firstBad = null;
            // 批下限调成 1：这组文档只有 36K，按默认下限每篇只切两三刀，切口安全就几乎没测到
            const minBatch = typeof MIN_BATCH_CHARS === 'number' ? MIN_BATCH_CHARS : 0;
            if (minBatch) MIN_BATCH_CHARS = 1;
            for (let k = 0; k < ${+(process.env.MDR_CHUNKFUZZ_N || 60)}; k++) {
                const lines = []; let len = 0;
                while (len < 36 * 1024) { const l = pool[rnd(pool.length)]; lines.push(l); len += l.length + 1; }
                const t = lines.join('\\n') + '\\n';
                const sp = splitForChunkedRender(t);
                if (!sp) continue;
                cut++;
                const box = document.createElement('div');
                await renderChunked(sp, box, () => false, null, true);
                const a = whole(t), b = box.innerHTML;
                if (a !== b) { bad++; if (!firstBad) { let i = 0; while (a[i] === b[i]) i++; firstBad = { at: i, whole: a.slice(Math.max(0, i - 200), i + 150), chunked: b.slice(Math.max(0, i - 200), i + 150), src: t }; } }
            }
            if (minBatch) MIN_BATCH_CHARS = minBatch;
            window.__cf = { bad, cut, firstBad };
        })(); true`);
        for (let k = 0; k < 2400 && !chunkFuzz; k++) { await sleep(250); chunkFuzz = await c.ev('window.__cf').catch(() => null); }
    }
    // 第一轮审查的另外几条：离开阅读页渲染作废、边出边读的位置会记下、猜目录、另一个标签页改了正在看的这篇
    let review1 = null;
    if (editBack) {
        await c.ev(`window.__r1 = null; (async () => {
            const sleep = ms => new Promise(r => setTimeout(r, ms));
            const t = await (await fetch('/__doc/mixed')).text();
            const db = { folders: [{ id: 'root', name: '默认文件夹', isOpen: true }], files: [{ id: 'big2', title: '大文档2', content: t, timestamp: Date.now(), isPinned: false, folderId: 'root' }] };
            await mutateDB(dest=>Object.assign(dest,db)); localStorage.removeItem('mdr-read-pos');
            const r = {};
            // ① 第一屏一出就去编辑页：阅读区不再接着长
            await switchState('home'); readerContent.textContent = '';   // 清掉上一个用例留下的正文，免得被它骗过
            const p1 = openDoc('big2');
            for (let k = 0; k < 2000 && !(currentState === 'read' && readerContent.children.length >= 5); k++) await sleep(2);
            r.leftMidRender = !window.__tocDone();
            await switchState('edit');
            const n1 = readerContent.children.length; await sleep(1500);
            r.staleOnLeave = { before: n1, after: readerContent.children.length };
            await p1.catch(() => {});
            // ② 渲染中往下读，渲染完回首页：位置记下了
            await switchState('home'); readerContent.textContent = '';
            const p2 = openDoc('big2');
            for (let k = 0; k < 2000 && !(currentState === 'read' && readerContent.children.length >= 200); k++) await sleep(2);
            r.scrolledMidRender = !window.__tocDone();
            vRead.scrollTop = 3000;   // 页面代码以外设的滚动（等同于人滑），不走 setReadScrollTop
            await p2; for (let k = 0; k < 600 && !window.__tocDone(); k++) await sleep(50);
            await sleep(400);
            await switchState('home');
            const pos = JSON.parse(localStorage.getItem('mdr-read-pos') || '{}').big2;
            r.posSaved = !!(pos && pos.r > 0);
            // ②b 渲染中只是点了一下页面（没滚）、再离开：原来存的位置不能被冲成 0（第三轮审查）
            const all = JSON.parse(localStorage.getItem('mdr-read-pos') || '{}');
            all.big2 = { i: -1, f: 0, n: 0, r: 0.6, t: Date.now() };
            localStorage.setItem('mdr-read-pos', JSON.stringify(all));
            readerContent.textContent = '';
            const p3 = openDoc('big2');
            for (let k = 0; k < 2000 && !(currentState === 'read' && readerContent.children.length >= 50); k++) await sleep(2);
            ['pointerdown', 'pointerup', 'click'].forEach(t => vRead.dispatchEvent(new PointerEvent(t, { bubbles: true })));
            vRead.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
            document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
            await p3; for (let k = 0; k < 600 && !window.__tocDone(); k++) await sleep(50);
            await sleep(400);
            await switchState('home');
            r.tapPos = JSON.parse(localStorage.getItem('mdr-read-pos') || '{}').big2;
            r.tapKeepsPos = !!(r.tapPos && Math.abs(r.tapPos.r - 0.6) < 1e-9);
            // ③ 猜目录
            r.guess = [guessHasToc('---\\ntitle: x\\n---\\n正文\\n\\n***\\n'), guessHasToc('正文\\n\\n---\\n\\n正文'), guessHasToc('标题\\n---\\n'), guessHasToc('# 标题'), guessHasToc('---\\ntitle: x\\n---\\n## 有')];
            // ④ 另一个标签页改了正在看的这篇：不卡、换上后还在原位
            await openDoc('big2'); for (let k = 0; k < 600 && !window.__tocDone(); k++) await sleep(50);
            await sleep(300);
            vRead.scrollTop = 20000; await sleep(200);
            const before = vRead.scrollTop;
            db.files[0].content = t.replace('第 0 章', '第 0 章（已改）');
            await atomic(revision, tx => { putDoc(tx, db.files[0]); return { write: true }; });
            __lt.length = 0;
            onExternalDBChange();
            for (let k = 0; k < 600 && !readerContent.textContent.includes('（已改）'); k++) await sleep(50);
            await sleep(500);
            r.inPlace = { changed: readerContent.textContent.includes('（已改）'), before, after: vRead.scrollTop, maxTask: Math.max(0, ...__lt) };
            window.__r1 = r;
        })(); true`);
        for (let k = 0; k < 1200 && !review1; k++) { await sleep(250); review1 = await c.ev('window.__r1').catch(() => null); }
    }
    const errors = c.errors.slice();
    await c.close(); srv.close();
    return { out, errors, fuzz, editBack, review1, chunkFuzz };
}

(async () => {
    const docs = corpus();
    const B = await renderAll(ROOT, docs);
    let A = null;
    if (process.env.MDR_BASE_DIR) A = await renderAll(path.resolve(process.env.MDR_BASE_DIR), docs);
    else if (!process.env.MDR_BIGDOC_ONLY) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-base-' + process.pid + '-'));
        fs.writeFileSync(path.join(dir, 'index.html'), execSync(`git show ${BASE_REF}:index.html`, { cwd: ROOT, maxBuffer: 64 << 20 }));
        try { A = await renderAll(dir, docs); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
    let fail = 0;
    const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fail++; };
    for (const name of Object.keys(docs)) {
        const b = B.out[name], a = A && A.out[name];
        const info = `新 ${b.ms}ms 最长任务 ${b.maxTask}ms 切成 ${b.pieces} 片` + (b.stats ? ` ${JSON.stringify(b.stats)}` : '') + (a ? ` | 旧 ${a.ms}ms 最长任务 ${a.maxTask}ms` : '');
        if (a) {
            // 2026-12-28 起行号栏是一整段文字、宽表格的表头多一个 class：这两处有意的结构变化先抹平再逐字比
            const flat = s => s.replace(/<div class="line-numbers-rows"[^>]*>[\s\S]*?<\/div>/g, m => m.replace(/<\/span><span>/g, '\n').replace(/<\/?span>/g, '')).replace(/<th class="roomy"/g, '<th');
            a.html = flat(a.html); b.html = flat(b.html);
            let i = 0; while (i < a.html.length && a.html[i] === b.html[i]) i++;
            check(a.html === b.html, `${name} 跟旧版逐字相同（${info}）` + (a.html === b.html ? '' :
                `\n    第 ${i} 个字起不同\n    旧：${JSON.stringify(a.html.slice(Math.max(0, i - 120), i + 120))}\n    新：${JSON.stringify(b.html.slice(Math.max(0, i - 120), i + 120))}`));
        } else console.log('     ' + name + '：' + info);
        // unclosed-font：开头一个没闭合的 <font>，后面只能一次做完，是已知局限，不查长任务
        // tab-giant-paragraph（300 KB 全是公式连成一段）：已知代价，线上版最长任务约 0.3 秒、这版约 1 秒，总时长 20 秒降到 13 秒，见 PROJECT_STATUS 第 18 条。只放宽这一篇
        const taskLimit = name === 'tab-giant-paragraph' ? 1200 * SLACK : MAX_TASK_MS;
        if (b.pieces && name !== 'unclosed-font') check(b.maxTask <= taskLimit, `${name} 分块渲染时最长一次任务 ${b.maxTask}ms ≤ ${taskLimit}ms`);
        check(b.pwn === undefined, `${name} 里夹带的脚本没有执行`);
    }
    check(B.out['mixed'].pieces > 1 && B.out['noblank'].pieces > 1 && B.out['math'].pieces > 1 && B.out['ref-dup'].pieces > 1 && B.out['html-start'].pieces > 1, '该切的文档确实切了');
    check(B.out['small'].pieces === 0, '小文档不切');
    check(B.out['ref-nested'].pieces > 1, '链接定义写在引用块里的也照样切（定义按 marked 登记的链接表补） ' + B.out['ref-nested'].pieces);
    check(B.fuzz && B.fuzz.bad === 0, '$$ 块公式 start() 新旧写法 6000 份随机文档（含 tab 空白行）输出逐字相同' + (B.fuzz && B.fuzz.firstBad ? '\n    ' + JSON.stringify(B.fuzz.firstBad) : ''));
    const eb = B.editBack || {};
    check(eb.plain && Math.abs(eb.plain.end - eb.plain.want) < 2 && eb.plain.reachedWhileRendering,
        '从编辑页回阅读页：渲染还没完就回到原位，渲染完还在原位 ' + JSON.stringify(eb.plain));
    check(eb.userScrolled && Math.abs(eb.userScrolled.end - 400) < 2,
        '从编辑页回阅读页：渲染中人自己滑到别处，渲染完不被拽回去 ' + JSON.stringify(eb.userScrolled));
    const cf = B.chunkFuzz || {};
    if (cf.firstBad) {   // 出错的那份原文存下来复现用（系统临时目录，不进仓库）
        const f = path.join(os.tmpdir(), 'mdr-chunkfuzz-bad-' + process.pid + '.md');
        fs.writeFileSync(f, cf.firstBad.src); delete cf.firstBad.src; cf.firstBad.savedTo = f;
    }
    check(cf.cut >= (+(process.env.MDR_CHUNKFUZZ_N || 60)) / 2 && cf.bad === 0, `随机拼的大文档：${cf.cut} 份切了块，分块渲染跟整篇渲染逐字相同（${cf.bad} 份不同）` + (cf.firstBad ? '\n    ' + JSON.stringify(cf.firstBad) : ''));
    const r1 = B.review1 || {};
    check(B.out['footnote-nested'].pieces === 0, '引用块里有脚注定义的不切');
    // 只看切分（就是分词，$ 的 start() 的代价全在这一步）。全部渲染完的时间是 KaTeX 排几千个公式本身，跟文档长度成正比（实测 75/150/300 KB 分词 9/20/45 ms）
    check(B.out['tab-giant-paragraph'].splitMs < 300 * SLACK, `空白行全带 tab 的 300 KB 一整段：切分（分词）${B.out['tab-giant-paragraph'].splitMs}ms < 300ms`);
    check(B.out['autolink-start'].pieces > 1, '开头是 <https://…>、邮箱、<T>、<p> 的文档照样切 ' + B.out['autolink-start'].pieces);
    check(B.out['many-defs'].pieces > 1 && B.out['many-defs'].splitMs < 300 * SLACK, `5000 个链接定义：切分 ${B.out['many-defs'].splitMs}ms < 300ms`);
    check(B.out['many-defs'].ms < 8000 * SLACK, `5000 个链接定义：全部渲染完 ${B.out['many-defs'].ms}ms < 8000ms`);
    check(r1.leftMidRender && r1.staleOnLeave && r1.staleOnLeave.after === r1.staleOnLeave.before, '第一屏一出就去编辑页：阅读区的分块渲染停下 ' + JSON.stringify([r1.leftMidRender, r1.staleOnLeave]));
    check(B.out['probe-lookalike'].stats && B.out['probe-lookalike'].stats.batches > 1, '文档里写了跟探针同名的属性：照样分好几批挂上去 ' + JSON.stringify(B.out['probe-lookalike'].stats));
    const bigRun = B.out['mixed'];
    check(bigRun && bigRun.stats && bigRun.stats.flushes < bigRun.stats.batches, '解析和挂载分开：挂上页面的次数比解析批数少 ' + JSON.stringify(bigRun && bigRun.stats));
    check(B.out['regex-in-code'].pieces > 1, '代码里有 /[^a-z]:/ 这种写法的文档照样切 ' + B.out['regex-in-code'].pieces);
    check(B.out['footnote-nested'].pieces === 0 && B.out['footnote-list-quote'].pieces === 0, '写在引用块、列表里的脚注（列表套引用块、定义带空格也算）：整篇不切 ' + B.out['footnote-list-quote'].pieces);
    check(r1.tapKeepsPos === true, '渲染过程中点了一下页面（没滚）、再离开：原来存的阅读位置不被冲掉 ' + JSON.stringify(r1.tapPos));
    check(r1.scrolledMidRender && r1.posSaved === true, '渲染过程中往下读、渲染完离开：读到的位置记下了');
    check(JSON.stringify(r1.guess) === JSON.stringify([false, false, true, true, true]), '猜目录：front matter、分隔线不算，下划线式标题、# 标题算 ' + JSON.stringify(r1.guess));
    // 已知局限（PROJECT_STATUS 第 17 条）：解析在页面外分块做、不卡，但换上新内容那一下浏览器要整篇排一次版，
    // 这份公式密集的语料空闲时实测 1.0–2.5 秒（旧版整篇解析 + 排版约 12 秒）。3000 ms 是防退步的护栏，不是「不卡」的标准
    check(r1.inPlace && r1.inPlace.changed && Math.abs(r1.inPlace.after - r1.inPlace.before) < 2 && r1.inPlace.maxTask <= 3000 * SLACK,
        '另一个标签页改了正在看的大文档：换上新内容、位置不动，最长一次任务 ≤ 3000ms（换上那一下要整篇排版，已知局限） ' + JSON.stringify(r1.inPlace));
    check(B.errors.length === 0, '新版页面没有报错 ' + JSON.stringify(B.errors));
    console.log(fail ? `\n${fail} 条没过` : '\n全部通过');
    process.exit(fail ? 1 : 0);
})();
