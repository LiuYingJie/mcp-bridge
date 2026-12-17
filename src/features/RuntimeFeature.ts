import {randomBytes} from "crypto";
import {URL} from "url";
import {HttpServer} from "../core/HttpServer";

type Pending = {
    command: any;
    sent: boolean;
    finish: (error?: string, value?: any) => void;
};
let session: {origin: string; token: string; client?: string; last: number; engine?: string; caps: string[]};
let pending: Pending;
const offline = "PREVIEW_UNAVAILABLE: 未连接或预览已断开。请用 runtime_pair 返回的链接打开本机预览，并确认实际加载的引擎支持预览桥 v1。";

export function resetPreview() {
    if (pending) pending.finish("PREVIEW_RESET: 配对已重置");
    session = undefined;
}

function pair({url}) {
    const target = new URL(url);
    if (target.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(target.hostname)
        || target.username || target.password || target.hash) {
        throw new Error("INVALID_URL: 请提供无片段的本机 HTTP 预览地址");
    }
    resetPreview();
    session = {origin:target.origin, token:randomBytes(24).toString("hex"), last:0, caps:[]};
    target.hash = "creator-agent=" + HttpServer.config.port + "." + session.token;
    return {open:target.href, message:"请打开此链接，再调用 runtime_status。重新配对将断开旧页面。"};
}

// 预览页只能取回白名单命令和回传结果。轮询不占用编辑器命令队列。
export function pollPreview(req, res) {
    const reject = () => { res.writeHead(403); res.end("{}"); };
    if (!session || req.method !== "POST" || req.headers.origin !== session.origin ||
        !["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) return reject();
    let msg;
    try { msg = JSON.parse(req.bodyString); } catch { return reject(); }
    if (!msg || msg.token !== session.token || msg.version !== 1 || typeof msg.client !== "string" ||
        !msg.client) return reject();
    if (session.client && session.client !== msg.client && Date.now()-session.last < 5000) {
        res.writeHead(409);
        return res.end("{}");
    }
    if (session.client && session.client !== msg.client && pending) pending.finish(offline);
    session.client = msg.client;
    session.last = Date.now();
    session.engine = msg.engine;
    session.caps = Array.isArray(msg.caps) ? msg.caps : [];
    if (pending && pending.sent && msg.id === pending.command.id) pending.finish(msg.error, msg.value);
    let command = {};
    if (pending && !pending.sent) {
        command = pending.command;
        pending.sent = true;
    }
    res.setHeader("Access-Control-Allow-Origin", session.origin);
    res.end(JSON.stringify(command));
}

function status() {
    const connected = !!session && Date.now() - session.last < 5000;
    return connected ? {connected, engine:session.engine, capabilities:session.caps}
        : {connected, reason:offline};
}

function request(action: string, args: any) {
    if (!status().connected) throw new Error(offline);
    if (!session.caps.includes(action)) throw new Error("UNSUPPORTED_CAPABILITY: " + action);
    if (pending) throw new Error("PREVIEW_BUSY");
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => pending.finish("PREVIEW_TIMEOUT: 未收到结果，请先检查游戏状态再决定是否重试"), 4000);
        pending = {
            command:{id:randomBytes(8).toString("hex"), action, args, expires:Date.now()+4000}, sent:false,
            finish(error, value) {
                clearTimeout(timer);
                pending = undefined;
                if (error) reject(new Error(error));
                else resolve(value);
            }
        };
    });
}

function tool(name: string, description: string, run: (args:any)=>any, properties = {}, required:string[] = []) {
    return {name:"runtime_"+name, description, run:async args => run(args),
        inputSchema:{type:"object", properties, required}};
}

const id = {type:"string", description:"当前预览 runtime_tree 返回的节点 ID"};
export const RuntimeFeature = {
    id:"runtime", title:"本机浏览器预览",
    tools:[
        tool("pair", "用实际的 Creator 本机预览 URL 配对，返回需打开的专用链接。", pair, {url:{type:"string"}}, ["url"]),
        tool("status", "检查当前页面是否支持预览桥及可用能力。", status),
        tool("tree", "读取运行中的节点、组件和文字。可指定子树根节点及深度，最多 200 项。", a=>request("tree",a),
            {id, depth:{type:"integer", minimum:0, maximum:20}, offset:{type:"integer",minimum:0}}),
        tool("inspect", "读取运行中节点的尺寸、位置、按钮和文字状态。", a=>request("inspect",a), {id}, ["id"]),
        tool("click", "在运行中节点中心派发触摸，可能被遮罩拦截。操作后重新查询状态。", a=>request("click",a), {id}, ["id"]),
        tool("disconnect", "撤销当前预览配对。", ()=>{resetPreview(); return {connected:false};})
    ]
};
