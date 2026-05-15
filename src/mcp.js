#!/usr/bin/env node
/**
 * webbridge — MCP 服务器
 * ======================
 *
 * 使用方式：npx kimi-webbridge mcp
 *
 * 架构：
 *   MCP Client (Claude Desktop / VS Code Copilot / Cursor 等)
 *       ↓  MCP 协议 (stdio)
 *   本服务器 (WebSocket 服务端, 端口 10086)
 *       ↓  WebSocket JSON 协议
 *   Kimi WebBridge Chrome Extension
 *       ↓  Chrome DevTools Protocol
 *   目标网页
 */

// ─── 前置检查 ──────────────────────────────────────────
import { randomUUID } from "node:crypto";

// ─── MCP SDK 导入 ──────────────────────────────────────
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    ListToolsRequestSchema,
    CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

// ─── WebSocket 服务器 ───────────────────────────────────
import { WebSocketServer } from "ws";

// ────────────────────────────────────────────────────────
// 配置
// ────────────────────────────────────────────────────────
const CONFIG = {
    WS_PORT: 10086,
    WS_PATH: "/ws",
    EXTENSION_TOOL_CALL_TIMEOUT: 60_000,   // 等待扩展响应的超时（毫秒）
    TOOL_DEFAULT_TIMEOUT: 30_000,
    HEARTBEAT_INTERVAL: 15_000,            // 服务端 ping 间隔
};

// ────────────────────────────────────────────────────────
// 扩展连接管理
// ────────────────────────────────────────────────────────
class ExtensionConnection {
    #ws = null;
    #pending = new Map();   // requestId → { resolve, reject, timer, toolName }
    #hbTimer = null;
    #connectedAt = null;
    #ready = false;

    get isConnected() {
        return this.#ws !== null && this.#ws.readyState === 1; // WebSocket.OPEN
    }

    get isReady() {
        return this.isConnected && this.#ready;
    }

    /** 绑定一个 WebSocket 连接 */
    attach(ws) {
        this.detach();
        this.#ws = ws;
        this.#connectedAt = Date.now();
        this.#ready = false;

        ws.on("message", (data) => {
            try {
                const msg = JSON.parse(data.toString());
                this.#onMessage(msg);
            } catch (e) {
                console.error(`[ws] 无效消息: ${e.message}`);
            }
        });

        ws.on("close", () => {
            console.error("[ws] 扩展已断开");
            this.#cleanup("扩展连接已关闭");
        });

        ws.on("error", (err) => {
            console.error(`[ws] 连接错误: ${err.message}`);
            this.#cleanup(`WebSocket 错误: ${err.message}`);
        });

        // 启动心跳
        this.#startHeartbeat();

        console.error(`[ws] ✅ 扩展已连接 (${ws._socket.remoteAddress})`);
    }

    /** 断开当前连接 */
    detach() {
        if (this.#ws) {
            try { this.#ws.close(); } catch { }
            this.#ws = null;
        }
        this.#cleanup("服务器主动断开");
    }

    /** 发送 tool_call 并等待扩展返回结果 */
    async callTool(toolName, args, timeout) {
        if (!this.isReady) {
            throw new Error(
                this.#ws === null
                    ? "扩展未连接 — 请确保 Kimi WebBridge 扩展已安装并连接到本服务器"
                    : "扩展已连接但尚未就绪（等待 hello 握手）"
            );
        }

        const requestId = randomUUID();
        const payload = { name: toolName, args: args || {} };

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(requestId);
                reject(new Error(
                    `工具 "${toolName}" 调用超时 (${timeout}ms) — 页面可能卡住或无响应`
                ));
            }, timeout);

            this.#pending.set(requestId, { resolve, reject, timer, toolName });

            try {
                this.#ws.send(JSON.stringify({
                    type: "tool_call",
                    requestId,
                    payload,
                }));
            } catch (e) {
                this.#pending.delete(requestId);
                clearTimeout(timer);
                reject(new Error(`发送 tool_call 失败: ${e.message}`));
            }
        });
    }

    // ─── 内部 ──────────────────────────────────────────

    #onMessage(msg) {
        switch (msg.type) {
            case "hello":
                console.error(`[ws] ← hello (扩展版本: ${msg.payload?.extensionVersion || "未知"})`);
                this.#ready = true;
                this.#send({ type: "hello_ack" });
                break;

            case "pong":
                break;

            case "tool_result": {
                const pending = this.#pending.get(msg.responseToRequestId);
                if (!pending) {
                    console.error(`[ws] ⚠ 收到未知 requestId 的 tool_result: ${msg.responseToRequestId}`);
                    return;
                }
                this.#pending.delete(msg.responseToRequestId);
                clearTimeout(pending.timer);

                if (msg.payload?.error) {
                    pending.reject(new Error(String(msg.payload.error)));
                } else {
                    pending.resolve(msg.payload?.data ?? {});
                }
                break;
            }

            default:
                console.error(`[ws] ⚠ 未处理的消息类型: ${msg.type}`);
        }
    }

    #send(data) {
        if (this.#ws && this.#ws.readyState === 1) {
            this.#ws.send(JSON.stringify(data));
        }
    }

    #startHeartbeat() {
        this.#stopHeartbeat();
        this.#hbTimer = setInterval(() => {
            if (this.isConnected) {
                this.#send({ type: "ping" });
            }
        }, CONFIG.HEARTBEAT_INTERVAL);
    }

    #stopHeartbeat() {
        if (this.#hbTimer) {
            clearInterval(this.#hbTimer);
            this.#hbTimer = null;
        }
    }

    /** 连接断开 / 出错时清理所有 pending 请求 */
    #cleanup(reason) {
        this.#stopHeartbeat();
        this.#ready = false;
        this.#ws = null;

        for (const [id, pending] of this.#pending) {
            clearTimeout(pending.timer);
            pending.reject(new Error(`工具 "${pending.toolName}" 调用失败: ${reason}`));
        }
        this.#pending.clear();
    }
}

// ────────────────────────────────────────────────────────
// 工具定义
// ────────────────────────────────────────────────────────

/** 辅助：创建一个 JSON Schema 字符串属性 */
const str = (desc, optional = false) => ({
    type: "string",
    description: desc,
    ...(optional ? {} : {}),  // 暂不需要处理 optional
});

const enumStr = (desc, values) => ({
    type: "string",
    description: desc,
    enum: values,
});

const intProp = (desc) => ({ type: "number", description: desc });
const boolProp = (desc) => ({ type: "boolean", description: desc });

/**
 * 所有工具的定义。
 * 每个工具包含：name, description, inputSchema, timeout(可选)
 */
const TOOL_DEFINITIONS = [
    // ── 导航 ────────────────────────────────────────
    {
        name: "navigate",
        description: "打开一个网页。支持在当前标签页导航或新建标签页。可用于登录、搜索、访问任意 URL。",
        inputSchema: {
            type: "object",
            properties: {
                url: { type: "string", description: "要打开的完整 URL（含协议，如 https://example.com）" },
                newTab: { type: "boolean", description: "是否在新标签页打开（默认 false，即在当前页导航）" },
                group_title: { type: "string", description: "可选的标签页分组名称，用于整理标签页" },
            },
            required: ["url"],
        },
        timeout: 40_000,
    },
    {
        name: "find_tab",
        description: "在已打开的标签页中查找匹配 URL 的标签页并切换到它。如果没找到会报错，此时应用 navigate 打开。",
        inputSchema: {
            type: "object",
            properties: {
                url: { type: "string", description: "要查找的 URL 关键词（支持 * 通配符）" },
            },
            required: ["url"],
        },
    },
    {
        name: "close_tab",
        description: "关闭当前标签页。",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
    {
        name: "list_tabs",
        description: "列出浏览器中所有打开的标签页，包括 URL、标题、分组信息。",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },

    // ── 页面内容提取 ────────────────────────────────
    {
        name: "evaluate",
        description: "在页面中执行 JavaScript 代码，并获取返回值。用于提取数据、检查页面状态、调用页面函数等。返回值的类型和内容取决于执行的代码。",
        inputSchema: {
            type: "object",
            properties: {
                code: { type: "string", description: "要执行的 JavaScript 代码" },
            },
            required: ["code"],
        },
        timeout: 15_000,
    },
    {
        name: "snapshot",
        description: "获取当前页面的无障碍树快照（Accessibility Tree），返回页面的结构化内容。包含所有可交互元素的角色、名称、值和层级关系。这是了解页面内容和结构的核心工具。",
        inputSchema: {
            type: "object",
            properties: {},
        },
        timeout: 15_000,
    },
    {
        name: "network",
        description: "网络请求捕获。cmd='start' 开始捕获，cmd='stop' 停止，cmd='list' 列出已捕获的请求，cmd='detail' 获取某个请求的响应体。",
        inputSchema: {
            type: "object",
            properties: {
                cmd: { type: "string", description: "操作命令: start / stop / list / detail", enum: ["start", "stop", "list", "detail"] },
                filter: { type: "string", description: "（仅 list）按 URL 关键词过滤" },
                requestId: { type: "string", description: "（仅 detail）要查看完整响应体的请求 ID" },
            },
            required: ["cmd"],
        },
        timeout: 20_000,
    },

    // ── 交互操作 ────────────────────────────────────
    {
        name: "snapshot_click",
        description: "通过无障碍 ref（如 @e1、@e2）点击页面元素。先用 snapshot 获取 ref，再用此工具点击。适合点击按钮、链接、选项等交互元素。",
        inputSchema: {
            type: "object",
            properties: {
                ref: { type: "string", description: "snapshot 返回的 @e 引用（如 @e1、@e12）" },
            },
            required: ["ref"],
        },
    },
    {
        name: "click",
        description: "通过 CSS 选择器点击页面元素。适合用精确的 CSS 选择器定位元素。如果选择器匹配多个元素，只会点击第一个。",
        inputSchema: {
            type: "object",
            properties: {
                selector: { type: "string", description: "CSS 选择器（如 #submit-btn、.login-button、button[type='submit']）" },
            },
            required: ["selector"],
        },
    },
    {
        name: "mouse_click",
        description: "模拟物理鼠标点击。比 click 更底层，会触发完整鼠标事件（mousedown → mouseup）。适合需要精确坐标或处理特殊元素的情况。",
        inputSchema: {
            type: "object",
            properties: {
                selector: { type: "string", description: "CSS 选择器或 @e ref" },
            },
            required: ["selector"],
        },
    },
    {
        name: "fill",
        description: "填写表单字段。支持普通 input、textarea 和 contentEditable 元素。会触发 input/change 事件，模拟真实用户输入。",
        inputSchema: {
            type: "object",
            properties: {
                selector: { type: "string", description: "CSS 选择器或 @e ref，指向要填写的输入框" },
                value: { type: "string", description: "要填入的内容" },
            },
            required: ["selector", "value"],
        },
    },
    {
        name: "send_keys",
        description: "发送键盘按键。支持修饰键组合如 Mod+A（全选）、Mod+C（复制），以及 Enter、Tab、Escape、ArrowDown 等。多个按键用空格分隔。",
        inputSchema: {
            type: "object",
            properties: {
                keys: { type: "string", description: "按键序列，如 'Enter' 或 'Mod+A' 或 'Control+C' 或 'Escape Tab Enter'" },
                repeat: { type: "number", description: "重复次数（1-100，默认 1）" },
            },
            required: ["keys"],
        },
    },
    {
        name: "key_type",
        description: "在页面上直接输入一段文本。使用 CDP Input.insertText，适合在输入框中输入内容。",
        inputSchema: {
            type: "object",
            properties: {
                text: { type: "string", description: "要输入的文本内容" },
            },
            required: ["text"],
        },
    },

    // ── 页面捕获 ────────────────────────────────────
    {
        name: "screenshot",
        description: "对当前页面截图。可选择截取整个页面或某个特定元素。返回 base64 编码的图片数据。",
        inputSchema: {
            type: "object",
            properties: {
                format: { type: "string", description: "图片格式: png 或 jpeg（默认 png）", enum: ["png", "jpeg"] },
                quality: { type: "number", description: "jpeg 质量（1-100，默认 80。仅 format=jpeg 时有效）" },
                selector: { type: "string", description: "可选，截取特定元素的 CSS 选择器或 @e ref" },
            },
        },
        timeout: 20_000,
    },
    {
        name: "save_as_pdf",
        description: "将当前页面保存为 PDF。支持设置纸张大小、缩放比例、背景打印等。返回 base64 编码的 PDF 数据。",
        inputSchema: {
            type: "object",
            properties: {
                paper_format: { type: "string", description: "纸张格式: letter / legal / a4 / a3 / tabloid（默认 letter）" },
                scale: { type: "number", description: "缩放比例 0.1-2.0（默认 1.0）" },
                print_background: { type: "boolean", description: "是否打印背景（默认 true）" },
                landscape: { type: "boolean", description: "是否横向（默认 false）" },
                file_name: { type: "string", description: "建议的文件名（仅供参考）" },
            },
        },
        timeout: 30_000,
    },

    // ── 文件操作 ────────────────────────────────────
    {
        name: "upload",
        description: "上传文件到页面中的文件输入框。提供 CSS 选择器和本地文件路径列表。",
        inputSchema: {
            type: "object",
            properties: {
                selector: { type: "string", description: "页面中 &lt;input type=&quot;file&quot;&gt; 元素的 CSS 选择器" },
                files: { type: "array", items: { type: "string" }, description: "要上传的本地文件绝对路径列表" },
            },
            required: ["selector", "files"],
        },
    },
];

// ────────────────────────────────────────────────────────
// 主程序
// ────────────────────────────────────────────────────────

async function main() {
    const extension = new ExtensionConnection();

    // ── 1. 启动 WebSocket 服务器 ─────────────────────
    const wss = new WebSocketServer({
        port: CONFIG.WS_PORT,
        path: CONFIG.WS_PATH,
    });

    wss.on("connection", (ws, req) => {
        // 等待第一条消息来判断是谁连上来了
        ws.once("message", (data) => {
            try {
                const msg = JSON.parse(data.toString());

                if (msg.type === "hello" && msg.payload?.extensionVersion) {
                    // ── 扩展连接 ───────────────
                    if (extension.isConnected) {
                        console.error("[ws] 已有扩展，拒绝重复连接");
                        ws.close(4000, "已有扩展连接");
                        return;
                    }
                    // 先 attach（注册消息处理器），再重新触发 hello 消息
                    ws.removeAllListeners("message");
                    extension.attach(ws);
                    ws.emit("message", data);
                    return;
                }

                if (msg.type === "tool_call") {
                    // ── CLI 工具连接 ────────────
                    if (!extension.isReady) {
                        ws.send(JSON.stringify({
                            type: "tool_result",
                            responseToRequestId: msg.requestId,
                            payload: { error: "扩展未就绪 — 请确保 Chrome 已打开且 Kimi WebBridge 扩展已连接" },
                        }));
                        ws.close();
                        return;
                    }

                    // 通过扩展连接转发请求
                    extension.callTool(msg.payload.name, msg.payload.args || {}, CONFIG.EXTENSION_TOOL_CALL_TIMEOUT)
                        .then((result) => {
                            ws.send(JSON.stringify({
                                type: "tool_result",
                                responseToRequestId: msg.requestId,
                                payload: { data: result },
                            }));
                            ws.close();
                        })
                        .catch((err) => {
                            ws.send(JSON.stringify({
                                type: "tool_result",
                                responseToRequestId: msg.requestId,
                                payload: { error: err.message },
                            }));
                            ws.close();
                        });
                    return;
                }

                // 未知消息类型
                console.error(`[ws] ⚠ 未知连接：消息类型=${msg.type}`);
                ws.close(4000, "未知协议");

            } catch (e) {
                console.error(`[ws] ⚠ 无效消息: ${e.message}`);
                ws.close(4000, "无效消息");
            }
        });
    });

    wss.on("error", (err) => {
        console.error(`[ws] 服务器错误: ${err.message}`);
        process.exit(1);
    });

    await new Promise((resolve) => wss.once("listening", resolve));

    // ── 2. 创建 MCP Server ───────────────────────────
    const server = new Server(
        {
            name: "kimi-webbridge-mcp",
            version: "1.0.0",
        },
        {
            capabilities: { tools: {} },
        }
    );

    // ── 列出工具 ─────────────────────────────────────
    server.setRequestHandler(ListToolsRequestSchema, async () => {
        return {
            tools: TOOL_DEFINITIONS.map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
            })),
        };
    });

    // ── 调用工具 ─────────────────────────────────────
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;

        const def = TOOL_DEFINITIONS.find((t) => t.name === name);
        if (!def) {
            return {
                content: [{ type: "text", text: `未知工具: "${name}"` }],
                isError: true,
            };
        }

        try {
            const timeout = def.timeout ?? CONFIG.TOOL_DEFAULT_TIMEOUT;
            const result = await extension.callTool(name, args ?? {}, timeout);

            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            };
        } catch (err) {
            return {
                content: [{ type: "text", text: err.message }],
                isError: true,
            };
        }
    });

    // ── 3. 启动 MCP Server（stdio） ──────────────────
    const transport = new StdioServerTransport();

    server.onclose = async () => {
        extension.detach();
        wss.close();
        process.exit(0);
    };

    await server.connect(transport);

    // ── 4. 启动提示 ─────────────────────────────────
    const uiUrl = `ws://127.0.0.1:${CONFIG.WS_PORT}${CONFIG.WS_PATH}`;

    console.error("╔══════════════════════════════════════════════════════╗");
    console.error("║        Kimi WebBridge MCP Server                    ║");
    console.error("╠══════════════════════════════════════════════════════╣");
    console.error(`║  WebSocket: ${uiUrl.padEnd(38)}║`);
    console.error("║  状态:     运行中                                    ║");
    console.error("╠══════════════════════════════════════════════════════╣");
    console.error("║  📌 使用步骤:                                       ║");
    console.error("║  1. 在 Chrome 中安装 Kimi WebBridge 扩展             ║");
    console.error("║  2. 扩展会自动连接到此服务器                          ║");
    console.error("║  3. 将本 MCP 服务器添加到你的 MCP 客户端              ║");
    console.error("║     (Claude Desktop / VS Code / Cursor 等)            ║");
    console.error("╚══════════════════════════════════════════════════════╝");
    console.error("");

    // 优雅退出
    process.on("SIGINT", () => server.close());
    process.on("SIGTERM", () => server.close());
}

export { main };

// 直接运行时自动启动（被 cli.js 导入时不自动运行）
const isMain =
    import.meta.url === `file://${process.argv[1]}` ||
    process.argv[1]?.endsWith("mcp.js");
if (isMain) {
    main().catch((err) => {
        console.error(`[fatal] ${err.message}`);
        process.exit(1);
    });
}
