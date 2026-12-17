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
    let target: URL;
    try { target = new URL(url); }
    catch { throw new Error("INVALID_URL: 请提供本机 HTTP 预览地址"); }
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
    const state = connected ? "connected" : !session ? "unpaired" : session.last ? "stale" : "awaiting_preview";
    return {connected, state, engine:session?.engine, capabilities:connected ? session.caps : [],
        lastSeenMs:session?.last ? Date.now()-session.last : null, busy:pending?.command.action,
        reason:connected ? undefined : state === "stale" ?
            "PREVIEW_UNAVAILABLE: 心跳中断，请检查页面关闭、后台暂停、浏览器原生弹窗或主线程阻塞。" : offline};
}

function request(action: string, args: any, timeout = 4000) {
    if (!status().connected) throw new Error(offline);
    if (!session.caps.includes(action)) throw new Error("UNSUPPORTED_CAPABILITY: " + action);
    if (pending) throw new Error("PREVIEW_BUSY");
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => pending.finish("PREVIEW_TIMEOUT: 未收到结果，请先检查游戏状态再决定是否重试"), timeout);
        pending = {
            command:{id:randomBytes(8).toString("hex"), action, args, expires:Date.now()+timeout}, sent:false,
            finish(error, value) {
                clearTimeout(timer);
                pending = undefined;
                if (error) reject(new Error(error));
                else resolve(value);
            }
        };
    });
}

// 每次等待只发一次短查询，间隔内不占用预览通道或编辑器队列。
async function waitFor(args) {
    const original = session;
    const client = session?.client;
    const until = Date.now() + (args.timeoutMs ?? 5000);
    while (Date.now() < until) {
        if (session !== original || session?.client !== client) throw new Error("PREVIEW_RESET");
        if (!pending) {
            try {
                const result:any = await request("wait", args, Math.min(4000, until-Date.now()));
                if (result.matched) return result;
            } catch (error) {
                if (Date.now() >= until && error.message.startsWith("PREVIEW_TIMEOUT")) break;
                throw error;
            }
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error("WAIT_TIMEOUT: 未满足等待条件");
}

function invalid(key:string): never {
    throw new Error("INVALID_PARAMS: " + key);
}

function check(key:string, value:any, rule:any) {
    if (rule.type === "array") {
        if (!Array.isArray(value) || value.length < rule.minItems || value.length > rule.maxItems) invalid(key);
        value.forEach(v => check(key, v, rule.items));
    } else if (rule.type === "integer" ? !Number.isInteger(value) : typeof value !== rule.type) invalid(key);
    if (typeof value === "string" && !value.trim()) invalid(key);
    if (typeof value === "number" && (!Number.isFinite(value) || value < rule.minimum || value > rule.maximum)) invalid(key);
    if (rule.enum && !rule.enum.includes(value)) invalid(key);
}

function tool(name:string, description:string, properties:any = {}, required:string[] = [], run = (a:any):any => request(name,a)) {
    return {name:"runtime_"+name, description, inputSchema:{type:"object", properties, required, additionalProperties:false},
        run:async (args:any) => {
            if (!args || typeof args !== "object" || Array.isArray(args)) invalid("arguments");
            for (const k of required) if (args[k] === undefined) invalid(k);
            for (const k of Object.keys(args)) {
                if (!Object.prototype.hasOwnProperty.call(properties,k)) invalid(k);
                check(k,args[k],properties[k]);
            }
            if (["find","wait"].includes(name) && !Object.keys(filters).some(k=>args[k] !== undefined)) invalid("需要查询条件");
            if (name === "touch" && args.phase !== "cancel" && !args.id && (args.x == null || args.y == null)) invalid("id 或 x,y");
            if (name === "drag" && !args.toId && (args.x == null || args.y == null)) invalid("toId 或 x,y");
            if (["touch","drag"].includes(name) && (args.x != null || args.y != null) &&
                (args.x == null || args.y == null || (name === "drag" ? args.toId : args.id))) invalid("目标坐标与节点不可混用");
            return run(args);
        }};
}

const str = {type:"string"};
const id = {...str, description:"当前页面 runtime_tree 或 runtime_find 返回的 ID"};
const int = (minimum:number, maximum:number) => ({type:"integer",minimum,maximum});
const choice = (...values:string[]) => ({type:"string", enum:values});
const coords = {x:{type:"number"},y:{type:"number"}};
const filters = {id, name:str, text:str, component:str, path:str, active:{type:"boolean"}, interactable:{type:"boolean"}};
export const RuntimeFeature = {
    id:"runtime", title:"本机浏览器预览",
    tools:[
        tool("pair","传入本机 HTTP 预览地址，打开返回的专用链接。旧配对会失效。",{url:str},["url"],pair),
        tool("status","查询状态、最后心跳、忙碌操作和引擎支持的能力。",{},[],status),
        tool("tree","读取节点子树，最多 200 项。",{id,depth:int(0,20),offset:int(0,1000000)}),
        tool("inspect","读取节点属性。Scene 只返回场景字段。",{id},["id"]),
        tool("click","在节点中心派发触摸，须另查结果。",{id},["id"]),
        tool("disconnect","断开预览并取消未完成请求。",{},[],()=>{resetPreview(); return {connected:false};}),
        tool("find","按条件组合精确查找，路径从场景或其子节点开始。默认最多 20 项。",{...filters,limit:int(1,100)}),
        tool("wait","等待组合条件成立或匹配消失。按 id 加 active、text 或 interactable 可等待属性变化。默认 5 秒。",
            {...filters,condition:choice("exists","missing"),timeoutMs:int(500,30000)},[],waitFor),
        tool("inspect_batch","按输入顺序批量读取，已销毁节点单独报错。",{ids:{type:"array",items:id,minItems:1,maxItems:100}},["ids"]),
        tool("screenshot","截取下一帧游戏画布 PNG，最长边默认 1280。",{maxSize:int(64,1600)}),
        tool("hit_test","按节点中心和触摸监听优先级估计命中与遮挡，不触发事件。",{id},["id"]),
        tool("drag","从 id 中心拖至 toId 或设计坐标 x,y，默认 400ms。",{id,toId:id,...coords,durationMs:int(50,2500)},["id"]),
        tool("touch","单指 start/move/end/cancel 或 longpress，传 id 或设计坐标 x,y，长按默认 800ms。10 秒无操作自动取消。",
            {phase:choice("start","move","end","cancel","longpress"),id,...coords,durationMs:int(50,2500)},["phase"]),
        tool("console","读取配对后最近的日志、异常与警告，可按序号增量读取。",{after:int(0,2147483647),limit:int(1,100),level:choice("log","info","warn","error","debug")}),
        tool("diff","首次建立基线，随后比较并替换基线。可指定子树 id，reset 重新建立基线。",{id,reset:{type:"boolean"}})
    ]
};
