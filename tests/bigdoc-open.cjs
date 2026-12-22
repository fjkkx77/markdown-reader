// 端到端量「在首页选一个大文件 → 进到阅读页」（2026-10-30）：新版、旧版各跑几轮交替着量，取中位数。
//   第一屏：阅读页里出现正文的时刻；全部渲染完：目录生成出来的时刻；最长一次主线程任务；之后连续滚动每帧多久。
// 用法：
//   node tests/bigdoc-open.cjs <文件.md> [轮数=3]
//   MDR_BASE=<提交>              对比的旧版（默认 3fd2505）
//   MDR_PLAYWRIGHT=<playwright 模块目录>  给了就再用 Playwright WebKit（iPhone 13 视口）量一遍
// 这台电脑上别的程序忙不忙会让数字差一倍，所以新旧交替跑、看中位数；结论只看同一轮里的对比。
const path = require('path'), http = require('http'), fs = require('fs'), os = require('os');
const { execSync } = require('child_process');
const { open, sleep } = require(process.env.MDR_PLAYWRIGHT?'./lib/pw.cjs':'./lib/cdp.cjs');
const ROOT = path.resolve(__dirname, '..');
const FILE = path.resolve(process.argv[2]);
const ROUNDS = +(process.argv[3] || 3);
const BASE_REF = process.env.MDR_BASE || '3fd2505';

function serveAsset(rel, root, s){
    const file=path.resolve(root,'.'+rel);
    if(!file.startsWith(root+path.sep)||!/^\/(?:vendor\/|[\w.-]+$)/.test(rel)){s.writeHead(403);return s.end()}
    fs.readFile(file,(error,data)=>{
        if(error){s.writeHead(404);return s.end()}
        s.writeHead(200,{'content-type':file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'application/octet-stream'});s.end(data)
    })
}
function serve(html) {
    return new Promise(res => {
        const srv = http.createServer((q, s) => { const rel=decodeURIComponent(new URL(q.url,'http://localhost').pathname); if(rel!=='/'&&rel!=='/index.html')return serveAsset(rel,ROOT,s); s.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); s.end(html); })
            .listen(0, '127.0.0.1', () => res(srv));
    });
}
const READY = "window.libraryLoaded || (typeof switchState==='function' && !!window.mermaid && !!window.katex)";
const INSTR = `window.__lt=[];new PerformanceObserver(l=>l.getEntries().forEach(e=>__lt.push(Math.round(e.duration)))).observe({type:'longtask'});true`;
const STATE = `(() => { const v = document.getElementById('view-read'), m = document.getElementById('reader-content');
    return { first: !!(v && !v.classList.contains('hidden') && m && m.children.length > 0 && !m.querySelector('.doc-loading')), done: window.libraryLoaded ? currentState==='read' && !readingTask && !!m.firstElementChild && !m.querySelector('.doc-loading') : !!document.querySelector('#toc-content .toc-link') }; })()`;
// 目录条目屏幕外的不排版（content-visibility），没排时的估计高度必须等于真实高度：同一级的条目高度只能有一种
const TOC_CHECK = `(() => { const by = {}; for (const a of document.querySelectorAll('#toc-content .toc-link')) { const k = a.className.replace(' active', ''); (by[k] = by[k] || new Set()).add(Math.round(a.getBoundingClientRect().height * 10) / 10); }
    return Object.values(by).every(v => v.size === 1) ? 'ok' : JSON.stringify(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, [...v]]))); })()`;
const SCROLL = `(async () => { const v = document.getElementById('view-read'); const out = [];
    for (let i = 0; i < 30; i++) { const a = performance.now(); v.scrollTop += 1500; await new Promise(r => requestAnimationFrame(() => r())); out.push(performance.now() - a); }
    out.sort((a, b) => a - b); return { median: Math.round(out[15]), worst: Math.round(out[29]) }; })()`;

async function chromeOnce(html) {
    const srv = await serve(html); const BASE = 'http://127.0.0.1:' + srv.address().port + '/';
    const c = await open(1280, 800, 1);
    try {
        // goto 只等 readyState，导航还没真正切过去时读到的是 about:blank（读 localStorage 会报 SecurityError），先等地址对上
        const gotoReal = async () => { await c.goto(BASE); for (let i = 0; i < 100 && !(await c.ev('location.href').catch(() => '')).startsWith(BASE); i++) await sleep(100); };
        await gotoReal(); await c.ev('localStorage.clear(); true'); await gotoReal();
        for (let i = 0; i < 300; i++) { if (await c.ev(READY).catch(() => false)) break; await sleep(100); }
        await c.ev(INSTR); await c.send('DOM.enable');
        const doc = await c.send('DOM.getDocument');
        const { nodeId } = await c.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-upload-home' });
        const t0 = Date.now(); let first = null, done = null;
        await c.send('DOM.setFileInputFiles', { nodeId, files: [FILE] });
        while (Date.now() - t0 < 600000) {
            const s = await c.ev(STATE).catch(() => ({}));
            if (s.first && first == null) first = Date.now() - t0;
            if (s.done) { done = Date.now() - t0; break; }
            await sleep(20);
        }
        await sleep(300);
        const maxTask = await c.ev('Math.max(0, ...__lt)'); const toc = await c.ev(TOC_CHECK);
        const scroll = await c.ev(SCROLL);
        return { first, done, maxTask, scroll, toc };
    } finally { await c.close(); srv.close(); }
}

async function webkitOnce(pw, html) {
    const srv = await serve(html); const BASE = 'http://127.0.0.1:' + srv.address().port + '/';
    const proxy = process.env.MDR_PROXY;
    // MDR_WEBKIT_EXE：playwright 版本跟本机装的 WebKit 对不上时，直接指定 Playwright.exe
    const b = await pw.webkit.launch({ executablePath: process.env.MDR_WEBKIT_EXE || undefined, proxy: proxy ? { server: proxy, bypass: '127.0.0.1,localhost' } : undefined });
    try {
        const p = await (await b.newContext({ ...pw.devices['iPhone 13'] })).newPage();
        await p.goto(BASE); await p.waitForFunction(READY, null, { timeout: 60000 });
        const t0 = Date.now(); let first = null, done = null;
        await p.setInputFiles('#file-upload-home', FILE);
        while (Date.now() - t0 < 600000) {
            const s = await p.evaluate(STATE).catch(() => ({}));
            if (s.first && first == null) first = Date.now() - t0;
            if (s.done) { done = Date.now() - t0; break; }
            await sleep(20);
        }
        await sleep(300);
        // WebKit 没有 longtask，用「探针回来要多久」近似：渲染期间每 20 ms 问一次，最长那次间隔就是最长卡顿
        return { first, done, maxTask: null, toc: await p.evaluate(TOC_CHECK), scroll: await p.evaluate(SCROLL) };
    } finally { await b.close(); srv.close(); }
}

const median = a => { const s = a.filter(x => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
function report(label, rs) {
    const m = k => median(rs.map(r => r[k]));
    console.log(`${label}：第一屏 ${m('first')} ms，全部渲染完 ${m('done')} ms，最长一次任务 ${m('maxTask') ?? '（WebKit 量不到）'} ms，` +
        `之后滚动每帧 中位 ${median(rs.map(r => r.scroll.median))} ms / 最慢 ${median(rs.map(r => r.scroll.worst))} ms` +
        `，目录条目高度一致：${[...new Set(rs.map(r => r.toc))].join('/')}（${rs.length} 轮：第一屏 ${rs.map(r => r.first).join('/')}，完 ${rs.map(r => r.done).join('/')}）`);
}

(async () => {
    const htmlNew = fs.readFileSync(path.join(ROOT, 'index.html'));
    const htmlOld = process.env.MDR_BIGDOC_ONLY ? null : execSync(`git show ${BASE_REF}:index.html`, { cwd: ROOT, maxBuffer: 64 << 20 });
    console.log(`文件：${path.basename(FILE)}（${(fs.statSync(FILE).size / 1048576).toFixed(2)} MB），对比旧版 ${BASE_REF}`);
    const R = { cn: [], co: [], wn: [], wo: [] };
    for (let i = 0; i < ROUNDS; i++) { R.cn.push(await chromeOnce(htmlNew)); if(htmlOld)R.co.push(await chromeOnce(htmlOld)); }
    report('Chrome 新版', R.cn); if(htmlOld)report('Chrome 旧版', R.co);
    if (process.env.MDR_PLAYWRIGHT) {
        const pw = require(process.env.MDR_PLAYWRIGHT);
        for (let i = 0; i < ROUNDS; i++) { R.wn.push(await webkitOnce(pw, htmlNew)); if(htmlOld)R.wo.push(await webkitOnce(pw, htmlOld)); }
        report('WebKit 新版', R.wn); if(htmlOld)report('WebKit 旧版', R.wo);
    }
    process.exit(0);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
