// 精简模式只改变 stdio 展示，HTTP、CLI 和工具执行共用原注册表。
export const compactTools = [
    {
        name: "creator_discover",
        description: "不传参列出领域，传 domain 列出工具，传 tool 读取完整参数和操作约束。",
        inputSchema: { type: "object", properties: { domain: {type:"string"}, tool: {type:"string"} } }
    },
    {
        name: "creator_call",
        description: "先用 creator_discover 查询工具定义，再按其约束调用。支持 runtime 预览操作。",
        inputSchema: { type: "object", properties: { tool: {type:"string"}, arguments: {type:"object"} }, required:["tool"] }
    }
];

function domain(name: string) {
    if (name.startsWith("runtime_")) return "runtime";
    if (name.startsWith("excel_")) return "excel";
    if (name.startsWith("capture_")) return "editor";
    if (/scene|prefab/.test(name)) return "scene";
    if (/node|gameobject|component|animation|vfx|reference/.test(name)) return "node";
    if (/asset|material|shader|texture|_sha$/.test(name)) return "asset";
    if (/script|text_edits|search_project/.test(name)) return "script";
    if (/editor|undo|menu|console|project_info|build_project/.test(name)) return "editor";
    return "bridge";
}

export function discover(tools: any[], args: any) {
    let data: any;
    if (args.tool) {
        data = tools.find(t => t.name === args.tool);
    } else if (args.domain) {
        const names = tools.filter(t => domain(t.name) === args.domain).map(t => t.name);
        if (names.length) data = names;
    } else {
        data = {};
        for (const t of tools) {
            const key = domain(t.name);
            data[key] = (data[key] || 0) + 1;
        }
    }
    return {isError: !data, content: [{type:"text", text: data ? JSON.stringify(data) : "未知工具或领域，请重新发现。"}]};
}
