// Isolate the cache by Pages subdirectory. No document, attachment or third-party requests.
const base=new URL('./',self.location.href);
const prefix='reader-shell-'+base.pathname+'-';
const cacheName=prefix+'5461a04f0859';
const core=[
  "apple-touch-icon.png",
  "backup.js",
  "database.js",
  "edit.js",
  "engine.js",
  "favicon-32.png",
  "files.js",
  "home.js",
  "icon.svg",
  "index.html",
  "library.css",
  "outline.js",
  "render.js",
  "search.js",
  "start.js",
  "stream.js",
  "vendor/@fortawesome/fontawesome-free/css/all.min.css",
  "vendor/@fortawesome/fontawesome-free/webfonts/fa-brands-400.woff2",
  "vendor/@fortawesome/fontawesome-free/webfonts/fa-regular-400.woff2",
  "vendor/@fortawesome/fontawesome-free/webfonts/fa-solid-900.woff2",
  "vendor/@fortawesome/fontawesome-free/webfonts/fa-v4compatibility.woff2",
  "vendor/@highlightjs/cdn-assets/highlight.min.js",
  "vendor/@highlightjs/cdn-assets/styles/github-dark.min.css",
  "vendor/@highlightjs/cdn-assets/styles/github.min.css",
  "vendor/dompurify/dist/purify.min.js",
  "vendor/github-markdown-css/github-markdown-dark.css",
  "vendor/github-markdown-css/github-markdown-light.css",
  "vendor/katex/dist/fonts/KaTeX_AMS-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Caligraphic-Bold.woff2",
  "vendor/katex/dist/fonts/KaTeX_Caligraphic-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Fraktur-Bold.woff2",
  "vendor/katex/dist/fonts/KaTeX_Fraktur-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Main-Bold.woff2",
  "vendor/katex/dist/fonts/KaTeX_Main-BoldItalic.woff2",
  "vendor/katex/dist/fonts/KaTeX_Main-Italic.woff2",
  "vendor/katex/dist/fonts/KaTeX_Main-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Math-BoldItalic.woff2",
  "vendor/katex/dist/fonts/KaTeX_Math-Italic.woff2",
  "vendor/katex/dist/fonts/KaTeX_SansSerif-Bold.woff2",
  "vendor/katex/dist/fonts/KaTeX_SansSerif-Italic.woff2",
  "vendor/katex/dist/fonts/KaTeX_SansSerif-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Script-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Size1-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Size2-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Size3-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Size4-Regular.woff2",
  "vendor/katex/dist/fonts/KaTeX_Typewriter-Regular.woff2",
  "vendor/katex/dist/katex.min.css",
  "vendor/katex/dist/katex.min.js",
  "vendor/marked-alert/dist/index.umd.js",
  "vendor/marked-footnote/dist/index.umd.js",
  "vendor/marked-highlight/lib/index.umd.js",
  "vendor/marked/marked.min.js"
];
const local=path=>new URL(path,base).href;
self.addEventListener('install',e=>e.waitUntil((async()=>{
    const store=await caches.open(cacheName);
    await store.addAll(core.map(path=>new Request(local(path),{cache:'reload'})));
})()));
self.addEventListener('activate',e=>e.waitUntil((async()=>{
    for(const key of await caches.keys())if(key.startsWith(prefix)&&key!==cacheName)await caches.delete(key);
    await self.clients.claim();
})()));
self.addEventListener('fetch',e=>{
    const url=new URL(e.request.url);
    if(e.request.method!=='GET'||url.origin!==base.origin||!url.pathname.startsWith(base.pathname))return;
    const path=url.pathname.slice(base.pathname.length)||'index.html';
    if(!core.includes(path)&&!path.startsWith('vendor/'))return;
    e.respondWith((async()=>{
        const store=await caches.open(cacheName),key=local(path);
        const hit=await store.match(key);
        if(hit)return hit;
        const response=await fetch(e.request);
        if(response.ok)try{await store.put(key,response.clone())}catch{}
        return response;
    })());
});
