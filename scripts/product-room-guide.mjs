import {readFileSync,writeFileSync} from 'node:fs'
import {createElement as h} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'

const file=name=>new URL('../docs/product-room/'+name,import.meta.url)
const source=readFileSync(file('README.md'),'utf8')
const render=text=>renderToStaticMarkup(h(Markdown,{remarkPlugins:[gfm],components:{
  table:({children})=>h('div',{className:'scroll'},h('table',null,children)),
  a:({href,children})=>h('a',{href:href==='ipc.md'?'#ipc':href},children)
}},text))
const [intro,...parts]=source.trim().split(/^## /m)
const chapters=parts.map(part=>{
  const match=part.match(/^(\d+)　(.+)\n/)
  if(!match)throw Error('章节需要序号')
  return {n:match[1],name:match[2],text:part.slice(match[0].length)}
})
const title=source.split('\n')[0].slice(2)
const toc=chapters.map(c=>'<a href="#ch'+c.n+'"><b>'+c.n+'</b>'+c.name+'</a>').join('')
const body=chapters.map(c=>'<section id="ch'+c.n+'"><h2><b>'+c.n+'</b>'+c.name+'</h2>'+render(c.text)+'</section>').join('')
const ipc=readFileSync(file('ipc.md'),'utf8').replace(/^# .*\n/,'').replace('](README.md)','](#top)')
const out=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title}</title>
<style>
*{box-sizing:border-box}html{--fg:#192937;--accent:#136b60;--line:#dde5e7;scroll-padding:26px}
body{margin:0 auto;max-width:1440px;background:#fff;color:var(--fg);font:16px/1.85 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft Yahei",sans-serif}
main{min-width:0;max-width:1072px;padding:50px clamp(22px,5vw,78px) 110px}
.layout{display:grid;grid-template-columns:286px minmax(0,1fr)}
nav{position:sticky;top:0;max-height:100vh;overflow:auto;padding:44px 18px 24px;background:#f4f7f7;border-right:1px solid var(--line);height:100vh}
nav strong{display:block;font-size:23px;letter-spacing:-.6px;margin-left:13px}nav small{display:block;margin:0 0 27px 14px;color:#5b7078;letter-spacing:1px}
a{color:var(--accent);text-decoration-thickness:1px;text-underline-offset:3px;overflow-wrap:anywhere}
nav a{display:flex;gap:11px;align-items:baseline;border-radius:6px;text-decoration:none;color:#3b5056;padding:8px 12px;font-size:14px}
nav a:hover,nav a:focus{background:#dceee8;color:#07473e}b{font:600 13px ui-monospace,monospace;color:var(--accent)}
header{background:#112f37;border-radius:16px;padding:clamp(24px,4vw,45px);color:#eaf6f3}header p:first-of-type{color:#92e7ca;font-size:14px;margin-top:6px}
header a{color:#96ead0}header p:last-of-type{margin-bottom:0;color:#cfdfdf;font-size:14px}
h1{line-height:1.4;letter-spacing:-.7px;font-size:clamp(25px,3vw,34px);margin:0 0 12px}
h2{font-size:25px;line-height:1.4;margin:0 0 23px;display:flex;align-items:center;gap:15px}h2 b{padding:9px 10px;border-radius:7px;background:#e2f3ee;font-size:17px}
h3{font-size:19px;margin:30px 0 10px}section{padding:44px 0 27px;border-bottom:1px solid var(--line)}
li{padding-left:6px;margin:10px 0}ul,ol{padding-left:23px}li::marker{color:var(--accent);font-weight:650}strong{color:inherit}
.scroll{max-width:100%;overflow:auto;margin:24px 0;border:1px solid var(--line);border-radius:10px}
table{font-size:14.5px;line-height:1.72;width:100%;border-collapse:collapse;text-align:left;min-width:580px}
td,th{padding:13px 15px;vertical-align:top;overflow-wrap:anywhere}
thead{background:#eff5f5}td{border-top:1px solid var(--line)}td:first-child{width:20%;font-weight:600}
#ipc td:first-child{width:36%}#ipc td:last-child{width:15%}
code{font: .89em/1.65 ui-monospace,Menlo,monospace;color:#165e5a;background:#edf5f3;border-radius:4px;padding:2px 4px;overflow-wrap:anywhere}
pre{overflow:auto;background:#f5f7fa;border:1px solid #e1e6ed;border-radius:10px;padding:20px}
pre code{background:transparent;color:#223f55;padding:0;font-size:13px}blockquote{margin:24px 0;padding:2px 20px;border-left:4px solid #50a38b;background:#f1f8f5}
footer{padding:23px 0;font-size:14px}
@media(max-width:940px){.layout{display:block}nav{position:static;display:grid;grid-template-columns:repeat(2,1fr);height:auto;max-height:none;padding:18px 12px}nav small,nav strong{grid-column:1/-1}nav small{margin-bottom:8px}nav a{padding:5px 9px;font-size:13px}main{padding-top:22px}}
@media(max-width:530px){nav{display:block}nav a{display:none}nav a:last-child{display:inline}body{font-size:15px}h2{font-size:22px}}
@media print{.layout{display:block}nav,footer{display:none}main{max-width:none;padding:0}header,header a,header p:first-of-type,header p:last-of-type{background:none;color:var(--fg);padding:0}body,table{font-size:10pt}.scroll{overflow:visible}table{min-width:0}h2,h3{break-after:avoid}tr,pre{break-inside:avoid}pre{white-space:pre-wrap}section{padding:24px 0}}
</style></head>
<body id="top"><div class="layout"><nav aria-label="章节"><strong>AhaStudio</strong><small>产品讨论室　/　开发框架</small>${toc}<a href="#ipc"><b>＋</b>IPC 与工具协议</a><a href="README.md">查看 Markdown 原文 ↗</a></nav>
<main><header>${render(intro)}</header>${body}<section id="ipc"><h2>附录　IPC 与只读工具</h2>${render(ipc)}</section>
<footer><a href="#top">返回顶部 ↑</a></footer></main></div></body></html>\n`
if(process.argv.includes('--check')){
  if(readFileSync(file('index.html'),'utf8')!==out)throw Error('开发框架阅读版需要重新生成')
}else writeFileSync(file('index.html'),out)
