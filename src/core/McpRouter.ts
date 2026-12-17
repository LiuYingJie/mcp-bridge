import { Logger } from "./Logger";
import { CommandQueue } from "./CommandQueue";
import { getToolsList } from "../tools/ToolRegistry";
import { ToolDispatcher } from "../tools/ToolDispatcher";
import { McpWrappers } from "./McpWrappers";
import { HttpServer } from "./HttpServer";
import { pollPreview } from "../features/RuntimeFeature";

declare const Editor: any;

function usesPreview(name, args): boolean {
	if (typeof name === "string" && name.startsWith("runtime_")) return true;
	if (name === "call_local_feature") return args?.feature === "runtime";
	return name === "batch_execute" && Array.isArray(args?.operations) &&
		args.operations.some(op => usesPreview(op?.tool, op?.params));
}

// 预览请求由 RuntimeFeature 单独限流。混合批次按原顺序逐条调度。
function dispatch(name, args, callback) {
	if (usesPreview(name, args)) {
		if (name !== "batch_execute") return ToolDispatcher.handleMcpCall(name, args, callback);
		const results = [];
		const next = () => {
			const op = args.operations[results.length];
			if (!op) return callback(null, results);
			dispatch(op.tool, op.params, (error, result) => {
				results.push({tool:op.tool, error, result});
				setImmediate(next);
			});
		};
		return next();
	}
	CommandQueue.enqueue(done => {
		ToolDispatcher.handleMcpCall(name, args, (err, result) => {
			try { callback(err, result); } finally { done(); }
		});
	}).catch(error => callback(String(error), null, 429));
}

export class McpRouter {
	public static handleRequest(req: any, res: any) {
		const url = req.url;
		if (url === "/runtime-poll") return pollPreview(req, res);
		const body = req.bodyString; // 附加在请求上的 body 字符串

		if (url === "/health") {
			const health = {
				active: HttpServer.config.active,
				bridgeVersion: require("../../package.json").version,
				port: HttpServer.config.port,
				projectPath: (typeof Editor !== "undefined" && Editor.Project && Editor.Project.path) || null,
				engineVersion: (typeof Editor !== "undefined" && Editor.App && Editor.App.version) || null,
			};
			res.writeHead(200);
			return res.end(JSON.stringify(health));
		}

		if (url === "/list-tools") {
			const tools = getToolsList();
			Logger.info(`AI Client requested tool list`);
			res.writeHead(200);
			return res.end(JSON.stringify({ tools: tools }));
		}

		if (url === "/list-resources") {
			const resources = McpWrappers.getResourcesList();
			Logger.info(`AI Client requested resource list`);
			res.writeHead(200);
			return res.end(JSON.stringify({ resources: resources }));
		}

		if (url === "/read-resource") {
			try {
				const { uri } = JSON.parse(body || "{}");
				Logger.mcp(`READ -> [${uri}]`);
				McpWrappers.handleReadResource(uri, (err: any, content: any) => {
					if (err) {
						Logger.error(`读取失败: ${err}`);
						res.writeHead(500);
						return res.end(JSON.stringify({ error: err }));
					}
					Logger.success(`读取成功: ${uri}`);
					res.writeHead(200);
					res.end(
						JSON.stringify({
							contents: [
								{
									uri: uri,
									mimeType: "application/json",
									text: typeof content === "string" ? content : JSON.stringify(content),
								},
							],
						}),
					);
				});
			} catch (e: any) {
				res.writeHead(500);
				res.end(JSON.stringify({ error: e.message }));
			}
			return;
		}

		if (url === "/call-tool") {
			try {
				const { name, arguments: args = {} } = JSON.parse(body || "{}");
				if (!args || typeof args !== "object" || Array.isArray(args)) {
					return res.end(JSON.stringify({isError:true,content:[{type:"text",text:"INVALID_PARAMS: arguments"}]}));
				}
				// 预览指令（含嵌套调用）只允许本机 CLI / stdio 代理提交。
				if (usesPreview(name, args) &&
					(req.headers.origin || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress))) {
					res.writeHead(403);
					return res.end(JSON.stringify({isError:true, content:[{type:"text", text:"LOCAL_ONLY"}]}));
				}
				let argsPreview = "";
				if (args) {
					try {
						argsPreview = typeof args === "object" ? JSON.stringify(args) : String(args);
					} catch (e) {
						argsPreview = "[无法序列化的参数]";
					}
				}
				Logger.mcp(`REQ -> [${name}] (队列长度: ${CommandQueue.getLength()}) 参数: ${argsPreview}`);

				dispatch(name, args, (err: any, result: any, status = 200) => {
						const response = {
							isError: !!err,
							content: [
								{
									type: "text",
									text: err
										? `Error: ${err}`
										: typeof result === "object"
											? JSON.stringify(result)
											: result,
								},
							],
						};
						if (err) {
							Logger.error(`RES <- [${name}] 失败: ${err}`);
						} else if (usesPreview(name, args)) {
							Logger.success(`RES <- [${name}] 预览请求完成`);
						} else {
							let preview = "";
							if (typeof result === "string") {
								preview = result;
							} else if (typeof result === "object") {
								try {
									preview = JSON.stringify(result);
								} catch (e) {
									preview = "Object (Circular/Unserializable)";
								}
							}
							Logger.success(`RES <- [${name}] 成功 : ${preview.replace(/creator-agent=[\d.]+[a-f0-9]+/g, "creator-agent=[redacted]")}`);
						}
						res.writeHead(status);
						res.end(JSON.stringify(response));
				});
			} catch (e: any) {
				if (e instanceof SyntaxError) {
					Logger.error(`JSON Parse Error: ${e.message}`);
					res.writeHead(400);
					res.end(JSON.stringify({ error: "Invalid JSON" }));
				} else {
					Logger.error(`Internal Server Error: ${e.message}`);
					res.writeHead(500);
					res.end(JSON.stringify({ error: e.message }));
				}
			}
			return;
		}

		res.writeHead(404);
		res.end(JSON.stringify({ error: "Not Found", url: url }));
	}
}
