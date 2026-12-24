import SwiftUI
import AppKit

// Keep the hit target fixed. Stretch the visual only, with the far end anchored.
private struct ShareSwitch: View {
    @Binding var isOn: Bool
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var translation: CGFloat?

    private let width: CGFloat = 38
    private let thumb: CGFloat = 18
    private let inset: CGFloat = 2
    private var travel: CGFloat { width - thumb - 2 * inset }

    private func position(_ delta: CGFloat) -> CGFloat {
        (isOn ? travel : 0) + delta
    }

    private func track(_ event: PressTracking.Event) {
        guard enabled else { translation = nil; return }
        switch event {
        case .press: break
        case .drag(let dx):
            translation = dx
        case .release(let dx):
            let x = position(dx)
            translation = nil
            guard x != travel / 2 else { return }
            let target = x > travel / 2
            if target != isOn { isOn = target }
        case .tap:
            translation = nil
            isOn.toggle()
        case .cancel:
            translation = nil
        }
    }

    var body: some View {
        let x = position(translation ?? 0)
        let clamped = min(travel, max(0, x))
        let progress = clamped / travel
        let over = x - clamped
        let pull = reduceMotion ? 0 : over / (abs(over) + 20)
        let spring = Animation.spring(response: 0.28, dampingFraction: 0.78)
        ZStack(alignment: .leading) {
            Capsule(style: .continuous).fill(Color(red: 105/255, green: 105/255, blue: 110/255))
            Capsule(style: .continuous).fill(Color(red: 52/255, green: 199/255, blue: 89/255))
                .opacity(progress)
            Capsule(style: .continuous).fill(.white)
                .frame(width: thumb, height: thumb)
                .shadow(color: .black.opacity(0.18), radius: 1.5, y: 1)
                .offset(x: inset + clamped)
        }
        .frame(width: width, height: thumb + 2 * inset)
        .scaleEffect(x: 1 + abs(pull) * 0.09, y: 1 - abs(pull) * 0.06)
        .offset(x: pull * width * 0.045)
        .animation(translation == nil && !reduceMotion ? spring : nil, value: x)
        .frame(width: 54, height: 32)
        .contentShape(Rectangle())
        .opacity(enabled ? 1 : 0.52)
        .overlay { PressTracking(handle: track).allowsHitTesting(enabled) }
        .onChange(of: enabled) { _,_ in translation = nil }
        .focusable(true, interactions: .activate)
        .onKeyPress(keys: [.space, .return], phases: .down) { _ in
            guard enabled else { return .ignored }
            isOn.toggle()
            return .handled
        }
        .accessibilityRepresentation {
            Toggle("启用共享", isOn: $isOn).toggleStyle(.switch)
        }
    }
}

struct SharingPanel: View {
    @ObservedObject var m: Model
    @State private var copied: String?
    @State private var feedback: Task<Void, Never>?
    @State private var copyingKey = false
    @State private var confirmReset = false
    @State private var didReset = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("网络共享").centeredText(.modelTitle)
                Spacer()
                Button { m.page = nil } label: {
                    Image(systemName: "xmark").font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary).frame(width: 26, height: 26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction).accessibilityLabel("关闭")
            }
            HStack(spacing: 10) {
                Image(systemName: "globe").font(.system(size: 16))
                    .foregroundStyle(m.access != nil ? accent : .secondary)
                Text("启用共享").centeredBody(500)
                Spacer(minLength: 0)
                ShareSwitch(isOn: Binding(get: { m.shareEnabled }, set: m.setSharing))
                    .id(m.selected?.id).disabled(m.selected == nil)
                Divider().frame(height: 16)
                Button { confirmReset = true } label: {
                    Text(m.resettingKey ? "重置中" : didReset ? "已重置" : "重置密钥")
                        .centeredBody(500)
                        .foregroundStyle(accent).frame(width: 56, height: 32).contentShape(Rectangle())
                }
                .buttonStyle(QuietButton()).disabled(m.resettingKey)
                .alert("重置访问密钥？", isPresented: $confirmReset) {
                    Button("取消", role: .cancel) {}
                    Button("重置密钥", role: .destructive) { m.resetShareKey() }
                } message: {
                    Text("旧密钥将立即失效，共享中的对话会断开。其他设备需要更新密钥。")
                }
            }
            .padding(.horizontal, 16).frame(height: 60)
            .haloSurface(HaloShape.row)

            VStack(spacing: 0) {
                row("API 地址", m.access?.url)
                Divider()
                row("模型 ID", m.access?.model, modelID:true, placeholder: m.showSharedModelLoading ? "加载中" : "—")
                Divider()
                if m.needsShareAuthorization {
                    Button(action:m.authorizeSharing) {
                        HStack {
                            Text("访问密钥").centeredBody(500)
                            Spacer()
                            Text("授权恢复共享").centeredBody(500).foregroundStyle(accent)
                        }.frame(height:50).contentShape(Rectangle())
                    }.buttonStyle(QuietButton()).disabled(m.resettingKey)
                } else {
                    row("访问密钥", m.access == nil ? nil : CopyLabel.mask, secret: true)
                }
            }
            .padding(.horizontal, 16)
            .haloSurface(HaloShape.row)

            if !m.shareError.isEmpty {
                spacedText(m.shareError).font(.glimmer(12)).foregroundStyle(accent)
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 4)
            }
        }
        .padding(.horizontal, 23).padding(.top, 6).padding(.bottom, 18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .onExitCommand { m.page = nil }
        .onDisappear { feedback?.cancel() }
        .onChange(of: m.access != nil) { _,_ in copied = nil }
        .onChange(of: m.keyRevision) { _,_ in showFeedback(reset: true) }
    }

    private func showFeedback(_ field: String? = nil, reset: Bool = false) {
        feedback?.cancel()
        copied = field
        didReset = reset
        feedback = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            if !Task.isCancelled { copied = nil; didReset = false }
        }
    }

    private func copy(_ text:String,_ title:String) {
        NSPasteboard.general.clearContents()
        if NSPasteboard.general.setString(text, forType:.string) {showFeedback(title)}
    }

    private func row(_ title: String, _ value: String?, secret: Bool = false, modelID:Bool=false, placeholder: String = "—") -> some View {
        let display = value ?? placeholder
        return Button {
            guard let value, m.access != nil, !m.resettingKey, !copyingKey else { return }
            if !secret {copy(value,title);return}
            copyingKey = true
            Task { @MainActor in
                defer { copyingKey = false }
                guard let key = await m.shareKeyForCopy(), m.page == .sharing else {return}
                copy(key,title)
            }
        } label: {
            HStack(spacing: 7) {
                spacedText(title).font(.glimmer(13,500)).fixedSize()
                CopyLabel(text: display, copied: value != nil && copied == title, modelID:modelID && value != nil)
                    .lineLimit(1)
                    .truncationMode(.middle).minimumScaleFactor(0.88)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .transaction { $0.animation = nil }
            }
            .foregroundStyle(.primary)
            .frame(height: 50).contentShape(Rectangle())
        }
        .buttonStyle(QuietButton(dimWhenDisabled: false)).disabled(value == nil || m.resettingKey)
        .accessibilityLabel("复制" + title).help("复制" + title)
    }
}
