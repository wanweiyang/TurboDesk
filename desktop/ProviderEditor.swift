import SwiftUI

private struct Preset: Identifiable {
    let name, openai, anthropic: String
    var id: String { name }
    static let options = [
        Preset(name: "", openai: "", anthropic: ""),
        Preset(name: "DeepSeek", openai: "https://api.deepseek.com", anthropic: "https://api.deepseek.com/anthropic"),
        Preset(name: "OpenAI", openai: "https://api.openai.com/v1", anthropic: ""),
        Preset(name: "Anthropic", openai: "", anthropic: "https://api.anthropic.com"),
        Preset(name: "Gemini", openai: "https://generativelanguage.googleapis.com/v1beta/openai", anthropic: ""),
        Preset(name: "OpenRouter", openai: "https://openrouter.ai/api/v1", anthropic: ""),
        Preset(name: "通义千问", openai: "https://dashscope.aliyuncs.com/compatible-mode/v1", anthropic: ""),
        Preset(name: "Moonshot", openai: "https://api.moonshot.cn/v1", anthropic: "")
    ]
}

struct ProviderEditor: View {
    @EnvironmentObject private var desk: Workspace
    @Environment(\.dismiss) private var dismiss
    let entry: ProviderEntry?
    @State private var preset = ""
    @State private var name = ""
    @State private var openai = ""
    @State private var anthropic = ""
    @State private var enabled = true
    @State private var keepalive = true
    @State private var deleting = false
    @State private var error = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(entry == nil ? "添加服务商" : "管理服务商").font(.title2.bold())
            if entry == nil {
                Picker("预设", selection: $preset) {
                    ForEach(Preset.options) { item in
                        Text(item.name.isEmpty ? "自定义" : item.name).tag(item.id)
                    }
                }.onChange(of: preset) {
                    guard let item = Preset.options.first(where: { $0.id == preset }) else { return }
                    name = item.name; openai = item.openai; anthropic = item.anthropic; error = ""
                }
            }
            LabeledContent("名称") { TextField("例如：工作账号", text: $name) }
            if let entry {
                Text(verbatim: "ID · \(entry.id.rawValue)").font(.callout.monospaced()).textSelection(.enabled)
            } else {
                Text("至少填写一个 HTTPS 上游地址。两个协议共用密钥，须使用相同域名。请确认域名可信，地址中不要填写密钥。")
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                VStack(alignment: .leading) {
                    Text("OpenAI 兼容 · Base URL（按上游要求保留 /v1）").font(.callout)
                    TextField("https://api.example.com/v1", text: $openai)
                    Text("Anthropic · Base URL（不含 /v1）").font(.callout).padding(.top, 6)
                    TextField("https://api.example.com", text: $anthropic)
                }
            }
            HStack(spacing: 24) {
                Toggle("启用服务商", isOn: $enabled)
                Toggle("后台保活", isOn: $keepalive).disabled(!enabled)
            }
            Text("保活会定期发送匿名 HEAD 请求。添加后 ID 和地址固定；更换地址需删除并重新添加，再配置密钥。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if !error.isEmpty { Text(error).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true) }
            HStack {
                if entry != nil {
                    Button("删除服务商…", role: .destructive) { deleting = true }
                }
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(entry == nil ? "添加" : "保存") { save() }.keyboardShortcut(.defaultAction)
            }
        }.textFieldStyle(.roundedBorder).disableAutocorrection(true).padding(24).frame(width: 520)
        .onAppear {
            if let entry { name = entry.name; enabled = entry.enabled; keepalive = entry.keepalive }
        }
        .alert("删除 \(entry?.name ?? "")？", isPresented: $deleting) {
            Button("取消", role: .cancel) {}
            Button("删除", role: .destructive) {
                do { try desk.removeSelected(); dismiss() } catch { self.error = error.localizedDescription }
            }
        } message: {
            Text("原本地接入地址将失效，同时删除桌面端已存密钥、目录和对话。网页端密钥需单独管理。")
        }
    }

    private func save() {
        do {
            if entry != nil {
                try desk.update(name: name, enabled: enabled, keepalive: keepalive)
            } else {
                try desk.add(.create(name: name, openai: openai, anthropic: anthropic, enabled: enabled, keepalive: keepalive))
            }
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}

struct ProviderDetails: View {
    @EnvironmentObject private var desk: Workspace
    @State private var managing = false
    var body: some View {
        let entry = desk.selected
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label(entry.enabled ? "已启用" : "已停用", systemImage: entry.enabled ? "checkmark.circle" : "pause.circle")
                    .foregroundStyle(entry.enabled ? Color.green : Color.orange)
                Text(entry.keepalive && entry.enabled ? "后台保活已开启" : "后台保活已关闭").foregroundStyle(.secondary)
                Spacer()
                Button("管理服务商…") { managing = true }.disabled(desk.busy)
            }
            ForEach(entry.wires, id: \.self) { wire in
                Text(verbatim: "\(wire.title) 上游 · \(wire == .openAI ? entry.openai : entry.anthropic)")
                    .font(.callout).textSelection(.enabled)
            }
        }.box().sheet(isPresented: $managing) { ProviderEditor(entry: entry) }
    }
}
