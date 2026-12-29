import SwiftUI
import AppKit

@main struct TurboDesk: App {
    @StateObject private var desk = Workspace()
    var body: some Scene {
        Window("TurboDesk", id: "main") {
            DeskView().environmentObject(desk)
                .frame(minWidth: 850, minHeight: 590)
                .task {
                    desk.restoreKeys()
                    await desk.startHelperIfNeeded()
                    while !Task.isCancelled {
                        await desk.refresh()
                        try? await Task.sleep(nanoseconds: 3_000_000_000)
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
                    desk.cancel(); desk.stopHelper()
                }
        }.defaultSize(width: 1050, height: 720).windowStyle(.hiddenTitleBar)
    }
}

extension View {
    func box() -> some View {
        padding(18).frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color.secondary.opacity(0.14)))
    }
}
struct CopyValue: View {
    let value: String
    @State private var copied = false
    var body: some View {
        HStack {
            Text(verbatim: value).font(.system(.body, design: .monospaced)).textSelection(.enabled)
            Spacer()
            Button {
                NSPasteboard.general.clearContents(); NSPasteboard.general.setString(value, forType: .string)
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now()+1.5) { copied = false }
            } label: { Image(systemName: copied ? "checkmark" : "doc.on.doc") }.help("复制")
        }
    }
}
struct DeskView: View {
    @EnvironmentObject var desk: Workspace
    @State private var deleting = false
    @State private var adding = false
    @State private var search = ""
    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 38,height: 38)
                Text("TurboDesk").font(.title2.bold())
            }.padding(.bottom,20)
            ForEach(Page.allCases, id: \.self) { page in
                Button { desk.page = page } label: {
                    Label(page.rawValue, systemImage: page.icon).font(.body.weight(.medium))
                        .padding(11).frame(maxWidth:.infinity, alignment:.leading)
                        .background(.white.opacity(desk.page == page ? 0.16 : 0), in: RoundedRectangle(cornerRadius:10))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
            Divider().background(.white.opacity(0.18))
            HStack {
                Text("服务商").font(.caption).foregroundStyle(.white.opacity(0.65))
                Spacer()
                Button { adding = true } label: { Label("添加", systemImage: "plus") }
                    .buttonStyle(.plain).disabled(desk.busy || desk.custom.count >= ProviderStore.limit)
                    .help("添加服务商（最多 32 个自定义服务商）")
            }
            ScrollViewReader { reader in
                ScrollView {
                    VStack(spacing: 3) {
                        ForEach(desk.providers) { node in
                            Button { desk.select(node.id) } label: {
                                HStack {
                                    Circle().fill(desk.provider == node.id ? Color.mint : .white.opacity(0.25)).frame(width:8,height:8)
                                    Text(node.name).lineLimit(1); Spacer()
                                    if !node.enabled { Image(systemName:"pause.circle").help("已停用") }
                                    if desk.saved[node.id] != nil { Image(systemName:"key.fill").font(.caption).help("已保存") }
                                }.padding(9).contentShape(Rectangle())
                                    .background(.white.opacity(desk.provider == node.id ? 0.12 : 0), in: RoundedRectangle(cornerRadius: 8))
                            }.id(node.id).buttonStyle(.plain).disabled(desk.sending).help("\(node.name) · \(node.id.rawValue)")
                        }
                    }
                }.onChange(of: desk.provider) { reader.scrollTo(desk.provider) }
            }
            Divider().background(.white.opacity(0.18))
            Label(desk.snapshot == nil ? "网关连接中" : "本地网关在线",systemImage:"network").font(.caption).padding(8)
                .foregroundStyle(desk.snapshot == nil ? Color.orange : Color.mint)
        }.padding(.horizontal,16).padding(.top,40).padding(.bottom,18).frame(width:200)
            .foregroundStyle(.white).background(LinearGradient(colors:[Color(red:0.10,green:0.14,blue:0.29),Color(red:0.08,green:0.12,blue:0.20)],startPoint:.top,endPoint:.bottom).ignoresSafeArea())
    }
    var body: some View {
        HStack(spacing:0) {
            sidebar
            VStack(alignment:.leading,spacing:20) {
                HStack {
                    Text(desk.page.rawValue).font(.largeTitle.bold()); Spacer()
                    if desk.page != .monitor {
                        Text(desk.selected.name).font(.headline).lineLimit(1)
                        Picker("协议",selection:$desk.wire) {
                            ForEach(desk.selected.wires,id:\.self) { Text($0.title).tag($0) }
                        }.labelsHidden().pickerStyle(.segmented).frame(width:205).disabled(desk.sending)
                    }
                }
                if let issue = desk.configIssue { Text(issue).foregroundStyle(.orange) }
                if !desk.selected.enabled && (desk.page == .chat || desk.page == .models) {
                    Button("该服务商已停用，前往管理服务商") { desk.page = .access }
                } else if desk.page == .chat { ChatView() }
                else {
                    ScrollView {
                        VStack(alignment:.leading, spacing:16) {
                            switch desk.page {
                            case .access: access
                            case .models: models
                            case .monitor: MonitorView()
                            case .chat: EmptyView()
                            }
                        }.padding(2)
                    }
                }
            }.padding(26).frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
        }.tint(.indigo).onChange(of: desk.channel) { search = "" }
        .sheet(isPresented: $adding) { ProviderEditor(entry: nil) }
    }
    @ViewBuilder private var access: some View {
        let id = desk.provider
        if !desk.selected.builtin { ProviderDetails() }
        VStack(alignment:.leading,spacing:14) {
            Label("\(desk.selected.name) API Key",systemImage:"lock.shield").font(.title3.bold())
            Text("仅用于本节点。密钥明文显示，保存后下次启动自动从 macOS 钥匙串读取。")
                .foregroundStyle(.secondary)
            TextField("输入 \(desk.selected.name) 的 API Key", text:Binding(get:{desk.keys[id] ?? ""},set:{ if desk.provider == id { desk.changeKey($0) } }))
                .id(id).disableAutocorrection(true).font(.system(.body,design:.monospaced)).textFieldStyle(.roundedBorder).controlSize(.large)
            HStack {
                Button("保存到钥匙串"){ desk.save() }.buttonStyle(.borderedProminent).disabled(desk.key.isEmpty)
                if let saved = desk.saved[desk.provider] {
                    if saved != desk.key { Button("还原"){ desk.changeKey(saved) } }
                    Button("删除已存密钥",role:.destructive){ deleting = true }
                }
                Spacer()
                Button("查询模型 →"){ desk.page = .models; desk.fetchModels() }.disabled(desk.key.isEmpty || !desk.selected.enabled)
            }
            if let note = desk.notices[desk.provider] { Text(note).font(.callout) }
            Text("更换密钥将清空该节点的对话和目录。桌面与网页凭据独立，不自动同步。")
                .font(.caption).foregroundStyle(.secondary)
        }.box().disabled(desk.busy)
        .alert("删除 \(desk.selected.name) 已保存的密钥？", isPresented:$deleting) {
            Button("取消",role:.cancel){}; Button("删除",role:.destructive){desk.forget()}
        }
        VStack(alignment:.leading,spacing:14) {
            Label("接入其他客户端",systemImage:"link").font(.title3.bold())
            if !desk.selected.enabled { Text("该服务商已停用，重新启用后接入地址才会生效。").foregroundStyle(.orange) }
            ForEach(desk.selected.wires,id:\.self) { wire in
                let base = Channel(provider:desk.provider,wire:wire).base
                Text(wire == .openAI ? "OpenAI 兼容 · Base URL" : "Claude Code · ANTHROPIC_BASE_URL").foregroundStyle(.secondary)
                CopyValue(value:base).id(base)
                if wire == .anthropic { CopyValue(value:"ANTHROPIC_BASE_URL=\(base) claude").id(base+"cli") }
            }
            Text("外部客户端需另行配置同一服务商的密钥。启动 Claude Code 前先检查终端凭据。")
                .font(.caption).foregroundStyle(.secondary)
        }.box()
    }
    @ViewBuilder private var models: some View {
        HStack {
            TextField("按模型 ID 搜索",text:$search).textFieldStyle(.roundedBorder)
            Button("刷新目录"){desk.fetchModels()}.disabled(desk.key.isEmpty || desk.busy)
            if desk.loading.contains(desk.channel){ ProgressView().controlSize(.small) }
        }
        if desk.key.isEmpty { Button("先配置 \(desk.selected.name) 密钥"){ desk.page = .access } }
        if let issue = desk.errors[desk.channel] { Text(issue).foregroundStyle(.orange) }
        HStack {
            TextField("也可直接填写模型 ID",text:Binding(get:{desk.choices[desk.channel] ?? ""},set:{ desk.choices[desk.channel]=$0 }))
                .textFieldStyle(.roundedBorder)
            Button("进入对话"){desk.page = .chat}.buttonStyle(.borderedProminent).disabled(desk.model.isEmpty || desk.key.isEmpty)
        }.disabled(desk.sending)
        let ids = desk.catalog[desk.channel] ?? []
        let matches = ids.filter {search.isEmpty || $0.localizedCaseInsensitiveContains(search)}
        Text("\(matches.count) / \(ids.count) 个模型 · 上游目录不保证当前协议和账户都有调用权限。")
            .font(.caption).foregroundStyle(.secondary)
        LazyVStack(spacing:8) {
            ForEach(matches,id:\.self){ id in
                HStack { CopyValue(value:id); Button("使用"){ desk.choices[desk.channel]=id; desk.page = .chat }.disabled(desk.sending) }.box()
            }
        }
    }
}
