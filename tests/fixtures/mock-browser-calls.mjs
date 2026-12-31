// Drive the shipped MCP proxy using the isolated mock CLI's host-provided launch config.
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import proxy from '../../dist-electron/agent-runtime/agent-mcp-server.cjs';

export async function checkBrowser(args, prompt, trace) {
  const config = args.find((v) => v.startsWith('mcp_servers.aha.env=')) || '';
  const env = Object.fromEntries(
    [...config.matchAll(/(AHA_AGENT_\w+)\s*=\s*("[^"]*")/g)].map((m) => [m[1], JSON.parse(m[2])]),
  );
  const target = proxy.endpoint(env);
  if (!target) throw Error('Browser MCP was not mounted');
  const input = new PassThrough(),
    output = new PassThrough();
  const done = proxy.runAgentMcpServer({ input, output, endpoint: target });
  let id = 0;
  async function rpc(name, args) {
    const received = once(output, 'data');
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: ++id,
        method: name ? 'tools/call' : 'tools/list',
        params: name ? { name, arguments: args } : {},
      }) + '\n',
    );
    const { result } = JSON.parse((await received)[0].toString());
    if (!name) return result.tools.map((t) => t.name).filter((t) => t.startsWith('Browser'));
    const meta = JSON.parse(result.content[0].text);
    if (result.content[1]?.type === 'image') {
      const image = Buffer.from(result.content[1].data, 'base64');
      writeFileSync(trace + '.jpg', image);
      meta.image = image.length;
    }
    return meta;
  }
  try {
    const tools = await rpc();
    const opened = await rpc('BrowserOpen', {});
    const report = { tools, opened, internalPort: Number(new URL(target.url).port) };
    if (opened.status !== 'ok') return report;
    const page = opened.page;
    const read = () => rpc('BrowserRead', { page });
    const interact = (args) => rpc('BrowserInteract', { page, ...args });
    report.first = await read();
    report.denied = await rpc('BrowserRead', { page: '00000000-0000-4000-8000-000000000001' });
    if (prompt.includes('检查操作光标')) {
      report.clicked = await interact({
        action: 'click',
        scan: report.first.scan,
        ref: report.first.controls.find((c) => c.label === '更新预览').ref,
      });
    }
    if (prompt.includes('检查工作区表单')) {
      const fill = report.first.controls.find((c) => c.action === 'fill');
      report.filled = await interact({ action: 'fill', scan: report.first.scan, ref: fill.ref, text: 'AhaStudio' });
      report.stale = await interact({ action: 'fill', scan: report.first.scan, ref: fill.ref, text: 'stale' });
      const second = await read();
      report.clicked = await interact({
        action: 'click',
        scan: second.scan,
        ref: second.controls.find((c) => c.label === '更新预览').ref,
      });
      report.scrolled = await interact({ action: 'scroll', dy: 100 });
      report.resized = await interact({ action: 'viewport', device: 'mobile' });
      await delay(400);
      report.after = await read();
    }
    report.image = await rpc('BrowserScreenshot', { page });
    report.errors = await rpc('BrowserConsole', { page });
    if (!opened.allowed.includes('interact')) report.blocked = await interact({ action: 'scroll', dy: 50 });
    if (prompt.includes('检查切换页面')) {
      report.route = await interact({
        action: 'click',
        scan: report.first.scan,
        ref: report.first.controls.find((c) => c.label === '切换页面').ref,
      });
      await delay(200);
      const press = (from, label) =>
        interact({ action: 'click', scan: from.scan, ref: report.first.controls.find((c) => c.label === label).ref });
      report.stale = await press(report.first, '更新预览');
      report.routed = await read();
      report.reloaded = await press(report.routed, '重新加载');
      report.fresh = await read();
      report.shot = await rpc('BrowserScreenshot', { page });
      report.again = await rpc('BrowserOpen', {});
      report.away = await press(report.fresh, '离开站点');
      await delay(200);
      report.gone = await read();
      report.back = await rpc('BrowserOpen', {});
      report.home = await rpc('BrowserRead', { page: report.back.page });
    }
    if (prompt.includes('服务重启')) {
      for (let i = 0; i < 80 && report.up?.status !== 'ok'; i++) {
        await delay(250);
        const next = await read();
        if (next.status !== 'ok') report.down = next;
        else if (report.down) report.up = next;
      }
    }
    if (prompt.includes('等我停止')) {
      for (let i = 0; i < 45; i++) {
        await delay(250);
        report.late = await read();
        if (report.late.status !== 'ok') break;
      }
    }
    if (report.late?.status === 'refused') report.reopen = await rpc('BrowserOpen', {});
    return report;
  } finally {
    input.end();
    await done;
  }
}
