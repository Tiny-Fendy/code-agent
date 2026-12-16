#!/usr/bin/env node
/**
 * VCR 样本录制脚本（L2.5）
 *
 * 录制需要真实 key 与网络，因此只在显式运行时使用；日常测试只跑回放。
 * 样本是「原始 SSE 文本块 + 请求信息」，回放时走真实解析路径。
 *
 * 用法：
 *   pnpm build:agent
 *   CODE_AGENT_API_KEY=sk-xxx node scripts/record-vcr.mjs \
 *     --out packages/agent-core/src/llm/vcr/__fixtures__/text-stream.json \
 *     --prompt "用一句话说明什么是 SSE"
 *
 * 可选参数：
 *   --model <name>    模型名（默认 deepseek-chat）
 *   --tools <path>    工具定义 JSON（数组，元素为 {name, description, parameters}）
 *   --base-url <url>  OpenAI 兼容端点（也可用 CODE_AGENT_BASE_URL）
 *
 * 注意：provider 协议变化后旧样本会版本失配，需要重新录制对应场景。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** 解析 --key value 形式参数 */
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = value;
      i += 1;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = process.env.CODE_AGENT_API_KEY;
  const baseUrl = args['base-url'] ?? process.env.CODE_AGENT_BASE_URL ?? 'https://api.deepseek.com/v1';

  if (!apiKey) {
    console.error('缺少 CODE_AGENT_API_KEY：录制需要真实端点凭证，回放不需要。');
    process.exit(1);
  }
  if (typeof args.out !== 'string' || typeof args.prompt !== 'string') {
    console.error('用法：node scripts/record-vcr.mjs --out <cassette.json> --prompt <文本> [--model m] [--tools tools.json]');
    process.exit(1);
  }

  let createRecordingFetch;
  let CASSETTE_VERSION;
  let OpenAICompatibleProvider;
  try {
    ({ createRecordingFetch, CASSETTE_VERSION } = await import(
      path.join(root, 'packages/agent-core/dist/llm/vcr/index.js')
    ));
    ({ OpenAICompatibleProvider } = await import(
      path.join(root, 'packages/agent-core/dist/llm/OpenAICompatible.js')
    ));
  } catch (err) {
    console.error('未找到 agent-core 构建产物，请先运行 `pnpm build:agent`。');
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const params = {
    model: args.model ?? 'deepseek-chat',
    messages: [{ role: 'user', content: args.prompt }],
    temperature: 0,
  };
  if (typeof args.tools === 'string') {
    const definitions = JSON.parse(readFileSync(args.tools, 'utf8'));
    params.tools = definitions;
  }

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = createRecordingFetch({
    inner: realFetch,
    onRecord: (call) => calls.push(call),
  });

  const provider = new OpenAICompatibleProvider(apiKey, baseUrl);
  let eventCount = 0;
  let terminal = 'none';
  for await (const event of provider.chat(params).events) {
    eventCount += 1;
    if (event.type === 'message_complete') terminal = 'message_complete';
    if (event.type === 'error') terminal = `error:${event.data?.kind ?? 'unknown'}`;
  }

  // 录制在响应流读完后落样本，消费结束通常已完成；留一拍兜底
  for (let i = 0; i < 20 && calls.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  globalThis.fetch = realFetch;

  if (calls.length === 0) {
    console.error('没有捕获到任何交换，未写入样本。');
    process.exit(1);
  }

  const cassette = {
    cassetteVersion: CASSETTE_VERSION,
    recordedAt: new Date().toISOString(),
    request: calls[0].request,
    exchanges: calls.map((call) => call.exchange),
  };

  const outPath = path.resolve(root, args.out);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(cassette, null, 2)}\n`, 'utf8');

  console.log(
    `已写入 ${path.relative(root, outPath)}：${cassette.exchanges.length} 次交换，` +
      `${cassette.exchanges.reduce((sum, e) => sum + e.chunks.length, 0)} 个数据块，` +
      `${eventCount} 个事件，终局 ${terminal}`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exit(1);
});
