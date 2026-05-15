#!/usr/bin/env node
/**
 * webbridge — 浏览器控制 CLI
 * ============================
 *
 * 使用方式：
 *
 *   # CLI 模式 — 执行一次浏览器操作
 *   npx kimi-webbridge navigate '{"url":"https://example.com"}'
 *   npx kimi-webbridge snapshot
 *   npx kimi-webbridge screenshot '{"format":"jpeg"}'
 *
 *   # MCP 模式 — 启动 MCP 服务器（供 Claude Desktop 等使用）
 *   npx kimi-webbridge mcp
 *
 *   # 交互模式 — 逐行输入指令
 *   npx kimi-webbridge
 *   {"action":"navigate","args":{"url":"https://example.com"}}
 *   {"action":"snapshot","args":{}}
 *   <Ctrl+D 退出>
 *
 * 环境变量:
 *   WS_URL=ws://127.0.0.1:10086/ws  （默认）
 *   WS_TIMEOUT=60000                 （超时毫秒，默认 60000）
 */

import WebSocket from "ws";

const WS_URL = process.env.WS_URL || "ws://127.0.0.1:10086/ws";
const TIMEOUT = parseInt(process.env.WS_TIMEOUT || "60000", 10);

// ─── 建立连接 → 发送指令 → 等结果 → 断开 ──────────
async function execute(action, args = {}) {
  const ws = new WebSocket(WS_URL);
  const start = Date.now();

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`[超时] "${action}" 在 ${TIMEOUT}ms 内未得到响应`));
    }, TIMEOUT);

    ws.on("open", () => {
      // 连接建立后直接发送 tool_call
      const requestId = crypto.randomUUID();
      ws._pending = { requestId, resolve, reject };

      ws.send(JSON.stringify({
        type: "tool_call",
        requestId,
        payload: { name: action, args },
      }));
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());

      if (msg.type === "pong") return;

      if (msg.type === "tool_result") {
        const pending = ws._pending;
        if (!pending || msg.responseToRequestId !== pending.requestId) return;

        clearTimeout(timeout);
        ws.close();

        const elapsed = Date.now() - start;
        const result = msg.payload?.data ?? {};

        // 输出机器可读的 JSON 到 stdout
        const output = {
          action,
          elapsed,
          success: !msg.payload?.error,
          ...(msg.payload?.error ? { error: msg.payload.error } : { data: result }),
        };
        resolve(output);
        return;
      }

      // 其他未预期的消息
      if (msg.type === "hello_ack") {
        // 扩展发的 hello_ack（但我们没发 hello，忽略）
        return;
      }
    });

    ws.on("error", (err) => {
      clearTimeout(timeout);
      reject(new Error(`[连接失败] ${WS_URL} — ${err.message}`));
    });

    ws.on("close", () => {
      clearTimeout(timeout);
      // 如果还没 resolve，说明异常断开
      if (ws._pending) {
        reject(new Error("[断开] WebSocket 连接在收到结果前断开"));
      }
    });
  });
}

// ─── 主入口 ──────────────────────────────────────────
async function main() {
  const args = process.argv.slice(2);

  // MCP 服务器模式
  if (args[0] === "mcp") {
    process.stderr.write("[webbridge] 启动 MCP 服务器...\n");
    const { main: mcpMain } = await import("./mcp.js");
    await mcpMain();
    return;
  }

  if (args.length === 0) {
    // ── 交互模式：从 stdin 逐行读 JSON ─────────────
    process.stderr.write(`[webbridge] 交互模式已启动，连接 ${WS_URL} ...\n`);
    process.stderr.write(`[webbridge] 每行输入一个 JSON: {"action":"...","args":{...}}\n`);
    process.stderr.write(`[webbridge] Ctrl+D 退出\n\n`);

    // 先验证连接是否可用
    try {
      const ping = await execute("snapshot", {});
      process.stderr.write(`[webbridge] ✅ 连接成功 (${ping.elapsed}ms)\n\n`);
    } catch (e) {
      process.stderr.write(`[webbridge] ❌ 连接失败: ${e.message}\n`);
      process.stderr.write(`  请确保: 1) Chrome 正在运行\n`);
      process.stderr.write(`          2) Kimi WebBridge 扩展已安装\n`);
      process.stderr.write(`          3) 扩展已连接到 ${WS_URL}\n\n`);
    }

    const lines = [];
    for await (const line of console) {
      if (!line.trim()) continue;
      lines.push(line);
      if (lines.length > 1) {
        // 可以批量处理，但这里逐条执行
      }
      try {
        const req = JSON.parse(line);
        if (!req.action) {
          process.stderr.write(`[webbridge] ⚠ 缺少 "action" 字段\n`);
          continue;
        }
        const result = await execute(req.action, req.args || {});
        console.log(JSON.stringify(result));
      } catch (e) {
        console.log(JSON.stringify({ error: e.message }));
      }
    }
  } else {
    // ── 单次执行模式：命令行参数 ──────────────────
    const action = args[0];
    let parsedArgs = {};

    if (args[1]) {
      try {
        parsedArgs = JSON.parse(args[1]);
      } catch {
        process.stderr.write(`[错误] 参数不是有效的 JSON: ${args[1]}\n`);
        process.exit(1);
      }
    }

    try {
      const result = await execute(action, parsedArgs);
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.success ? 0 : 1);
    } catch (e) {
      console.log(JSON.stringify({ action, error: e.message }, null, 2));
      process.exit(1);
    }
  }
}

main();
