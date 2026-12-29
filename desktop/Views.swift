import SwiftUI

struct ChatView: View {
    @EnvironmentObject var desk: Workspace
    @State private var confirmClear = false
    var body: some View {
        let thread = desk.thread
        let messages = desk.history[thread, default: []]
        HStack {
            Button(desk.model.isEmpty ? "选择模型" : desk.model) { desk.page = .models }.disabled(desk.sending)
            Text("仅本次会话保留").font(.caption).foregroundStyle(.secondary)
            Spacer()
            Button("清空对话") { confirmClear = true }.disabled(messages.isEmpty || desk.sending)
                .alert("清空当前模型的对话？",isPresented:$confirmClear){
                    Button("取消",role:.cancel){}
                    Button("清空",role:.destructive){desk.history[thread] = nil;desk.errors[thread.channel] = nil}
                }
        }
        if messages.isEmpty {
            VStack(spacing:14) {
                Image(systemName:"sparkles").font(.system(size:36)).foregroundStyle(.indigo)
                Text("今天想做什么？").font(.title.bold())
                if desk.key.isEmpty { Button("设置 \(desk.selected.name) 密钥"){desk.page = .access} }
                else if desk.model.isEmpty { Button("选择模型或输入 ID"){desk.page = .models; desk.fetchModels()} }
                else { Text("消息发送至 \(desk.selected.name)，按服务商规则计费。") }
            }.frame(maxWidth:.infinity,maxHeight:.infinity)
        } else {
            ScrollViewReader { scroll in
                ScrollView {
                    LazyVStack(alignment:.leading,spacing:14){
                        ForEach(messages.indices,id:\.self){ i in
                            message(messages[i].content, user:messages[i].role == "user")
                        }
                        if desk.sending {message(desk.partial.isEmpty ? "正在等待回复…" : desk.partial,user:false)}
                        Color.clear.frame(height:2).id("bottom")
                    }
                }.onChange(of:desk.partial){ scroll.scrollTo("bottom",anchor:.bottom) }
                 .onChange(of:messages.count){ scroll.scrollTo("bottom",anchor:.bottom) }
            }
        }
        if let error = desk.errors[desk.channel] {Text(error).foregroundStyle(.orange)}
        HStack(alignment:.bottom) {
            TextField("输入消息…",text:Binding(get:{desk.drafts[thread] ?? ""},set:{desk.drafts[thread]=$0}),axis:.vertical)
                .lineLimit(2...8).textFieldStyle(.plain).disabled(desk.sending)
            if desk.sending { Button("停止"){desk.cancel()} }
            else {
                Button("发送 ⌘↩"){desk.send()}.buttonStyle(.borderedProminent).keyboardShortcut(.return,modifiers:.command)
                    .disabled(desk.busy || desk.key.isEmpty || desk.model.isEmpty || desk.draft.isEmpty)
            }
        }.box()
    }
    private func message(_ text: String, user: Bool) -> some View {
        VStack(alignment:.leading,spacing:8){
            Text(user ? "我" : desk.model).font(.caption.bold()).foregroundStyle(user ? Color.secondary : .indigo)
            Text(verbatim:text).textSelection(.enabled).lineSpacing(4).fixedSize(horizontal:false,vertical:true)
        }.box()
    }
}

struct MonitorView: View {
    @EnvironmentObject var desk: Workspace
    private func ms(_ value: Double?) -> String {
        guard let value, value > 0 else { return "—" }
        return String(format:"%.1f ms",value)
    }
    var body: some View {
        HStack {
            Button("服务商测速"){Task {await desk.probe()}}.disabled(desk.probing || desk.snapshot == nil)
            Text(desk.networkNote).font(.caption);Spacer()
            Link("打开网页面板 ↗",destination:URL(string:"http://127.0.0.1:8787/dashboard")!)
        }
        if desk.snapshot == nil {
            Button("重新连接或启动内置代理"){Task{await desk.startHelperIfNeeded()}}
        }
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 255), spacing: 14)], spacing: 14) {
            ForEach(desk.providers) { node in
                let probe = node.enabled ? desk.snapshot?.probes[node.id.rawValue] : nil
                let stat = desk.snapshot?.routes[node.id.rawValue]
                VStack(alignment:.leading,spacing:16) {
                    Text(node.name).font(.title2.bold()).lineLimit(1).help(node.id.rawValue)
                    Text(!node.enabled ? "已停用" : node.keepalive ? "后台保活已开启" : "后台保活已关闭").font(.caption).foregroundStyle(.secondary)
                    LabeledContent("连接池",value:ms(probe?.warm_ms))
                    LabeledContent("上次冷直连",value:ms(probe?.cold_ms))
                    LabeledContent("协议",value:probe?.protocol ?? "—")
                    Divider()
                    LabeledContent("请求数",value:String(stat?.requests ?? 0))
                    LabeledContent("流式样本",value:String(stat?.samples ?? 0))
                    LabeledContent("首文本",value:ms(stat?.ttft_ms))
                    LabeledContent("输出 Token",value:(stat?.tokens ?? 0)>0 ? String(stat?.tokens ?? 0) : "—")
                    LabeledContent("生成速度",value:(stat?.tokens_per_second ?? 0)>0 ? String(format:"%.1f t/s",stat?.tokens_per_second ?? 0) : "—")
                }.monospacedDigit().box()
            }
        }
        Text("每 3 秒更新。测速只发送匿名 HEAD 请求，不调用模型。最近一次有效流式回复的速度由上游输出用量估算。")
            .foregroundStyle(.secondary).font(.caption)
    }
}
