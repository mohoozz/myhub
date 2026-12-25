import SwiftUI
import UIKit
import UniformTypeIdentifiers
import PhotosUI

/// 浏览导航位置（连接源内某目录）
struct BrowseLocation: Hashable, Codable {
    var connectionID: Int64
    var path: String
}

/// 浏览内容区滚动偏移上报：minY >= 0 表示已回到顶部。
private struct BrowseScrollOffsetKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

/// 目录浏览页（浏览 + ~105 文件操作）
struct BrowseDirectoryView: View {
    let connection: Connection
    let path: String
    @Binding var navPath: NavigationPath
    /// 可用连接源（移动/复制跨源目标选择）
    var connections: [Connection] = []

    @StateObject private var viewModel: BrowseDirectoryViewModel
    /// 「定位到原路径」全局状态：本目录若为目标文件所在目录则滚动定位 + 呼吸灯高亮
    @EnvironmentObject private var locator: BrowseLocator
    @EnvironmentObject private var player: PlayerPresenter
    @EnvironmentObject private var novelReader: NovelReaderPresenter
    @EnvironmentObject private var comicReader: ComicReaderPresenter
    @EnvironmentObject private var txtReader: TxtReaderPresenter
    @EnvironmentObject private var popupMenu: PopupMenuPresenter
    /// 阅读进度记录（用于文件项进度环，参考 Flutter 浏览界面）
    @ObservedObject private var readingHistory = ReadingHistoryStore.shared
    /// 播放引擎状态（区分播放中/暂停，仅播放中才高亮）
    @ObservedObject private var playerCore = PlayerCore.shared

    /// 全局底部装饰（悬浮页签栏 / mini 播放器）占用高度：底部覆盖层据此抬升
    @Environment(\.bottomChromeHeight) private var bottomChromeHeight
    /// 多选态隐藏全局悬浮页签栏（回写 RootView，底部让给操作栏）
    @Environment(\.bottomTabBarHidden) private var bottomTabBarHidden

    @State private var sheet: SheetRoute?
    @State private var fullScreen: FullScreenRoute?
    @State private var renaming: FileEntry?
    @State private var renameText = ""
    @State private var showNewFolder = false
    @State private var newFolderName = ""
    @State private var showImporter = false
    @State private var showPhotosPicker = false
    @State private var photoSelection: [PhotosPickerItem] = []
    @State private var deletingPaths: Set<String>?
    @State private var forceDeletePaths: Set<String>?
    /// 回收站移动失败原因（占用/网络/不支持）：「无法使用回收站」弹窗附带展示
    @State private var forceDeleteReason: String?
    /// 搜索框显隐：滚到顶部显示、下滑超过搜索框高度隐藏，带迟滞避免抖动
    @State private var showSearchBar = true
    /// 搜索输入框焦点：聚焦期间锁定搜索框可见，避免键盘弹出引发的布局抖动把它收起
    @FocusState private var searchFieldFocused: Bool
    /// 已因「定位到原路径」清空过搜索词的定位 token：每次定位只清一次，避免输入过程中反复清空
    @State private var clearedSearchToken: UUID?
    /// 左滑删除后的「撤销」提示条
    @StateObject private var undoToast = UndoToastState()

    /// 搜索框当前是否可见：滚动显隐状态为准，但输入中（已聚焦）始终保持展开
    private var isSearchBarVisible: Bool {
        showSearchBar || searchFieldFocused
    }

    init(
        connection: Connection,
        path: String,
        navPath: Binding<NavigationPath>,
        connections: [Connection] = []
    ) {
        self.connection = connection
        self.path = StoragePath.normalize(path)
        self._navPath = navPath
        self.connections = connections
        _viewModel = StateObject(
            wrappedValue: BrowseDirectoryViewModel(connection: connection, path: path)
        )
    }

    private var connectionID: Int64 { connection.id ?? 0 }

 // MARK: - 删除前释放文件占用

    /// 删除确认文案：开启「删除时移除同名文件」后，实际删除数量会多于选中项，需如实告知
    private var deleteConfirmMessage: String {
        let selected = deletingPaths ?? []
        let count = viewModel.deleteTargets(for: selected).count
        let companion = count > selected.count ? "（含 \(count - selected.count) 个同名/语言后缀文件）" : ""
        return "将删除 \(count) 个项目\(companion)（保留 \(AppSettings.Trash.retentionDays) 天，可在回收站还原）"
    }

    /// 「无法使用回收站」弹窗文案：附失败原因（占用/网络/权限），便于用户判断重试时机
    private var forceDeleteMessage: String {
        var text = "该连接源不支持回收站或部分项目移动失败"
        if let reason = forceDeleteReason, !reason.isEmpty {
            text += "（\(reason)）"
        }
        let count = viewModel.deleteTargets(for: forceDeletePaths ?? []).count
        text += "，将彻底删除剩余的 \(count) 个项目，不可恢复。"
        return text
    }

    /// 待删项包含当前播放（含 mini）的文件时先停止播放并稍候
    private func releasePlaybackIfNeeded(_ paths: Set<String>) async {
        // 同时看呈现态与播放内核：极端情况下呈现层已清空而内核仍持有会话，同样要停掉，
        // 否则内核的周期上报/收尾上报会把已删文件的进度记录写回来
        let candidates = [player.current, PlayerCore.shared.request?.item].compactMap { $0 }
        guard let hit = candidates.first(where: {
            ($0.connectionID ?? 0) == connectionID && paths.contains($0.path)
        }) else { return }
        AppLogger.shared.log("删除前停止播放被删文件 path=\(hit.path)", module: "browse")
        player.close()
        // 轮询等待 PlayerCore 注销串流会话（reader.cancel 立即置位并停止在途请求）
        for _ in 0..<10 {
            if PlayerCore.shared.request == nil { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        // 再等一小段，让取消的在途请求传播到服务端（释放读取句柄）
        try? await Task.sleep(nanoseconds: 150_000_000)
    }

 // MARK: - 导航栏标题

    /// 导航栏标题：普通浏览态显示当前目录名，多选态显示已选数量
    private var navigationTitleText: String {
        viewModel.isSelecting
            ? "已选 \(viewModel.selection?.count ?? 0) 项"
            : currentDirectoryName
    }

    /// 当前目录名：根目录回退显示连接名（面包屑已删除，目录归属改由导航栏承载）
    private var currentDirectoryName: String {
        let normalized = StoragePath.normalize(viewModel.path)
        return normalized == "/" ? connection.name : StoragePath.fileName(of: normalized)
    }

 // MARK: - 定位到原路径

    /// 目标文件全路径：仅当本目录是「定位目标」的所在目录时非 nil（其余目录层不参与高亮/滚动）
    private var highlightPath: String? {
        guard let highlight = locator.highlight,
              highlight.connectionID == connectionID,
              StoragePath.parent(of: highlight.path) == path
        else { return nil }
        return highlight.path
    }

    /// 本次定位 token：同一文件重复定位时值不同，驱动重新滚动定位
    private var highlightToken: UUID? { highlightPath == nil ? nil : locator.highlight?.token }

    /// 定位滚动任务键：目标路径 / 定位 token / 目录加载态 / 展示条目数 / 搜索框聚焦态
    private struct HighlightScrollKey: Equatable {
        var path: String?
        var token: UUID?
        var loaded: Bool
        var count: Int
        var focused: Bool
    }

    private var highlightScrollKey: HighlightScrollKey {
        HighlightScrollKey(
            path: highlightPath,
            token: highlightToken,
            loaded: viewModel.state == .loaded,
            count: viewModel.displayedEntries.count,
            focused: searchFieldFocused
        )
    }

    /// 当前连接源下 `filePath -> percent(0~1)` 进度映射（无记录的文件取不到即为 nil）
    private var progressByPath: [String: Double] {
        var map: [String: Double] = [:]
        for record in readingHistory.records where record.connectionID == connectionID {
            map[record.filePath] = record.percent
        }
        return map
    }

    /// 该文件项是否正在（mini）播放器播放：来源连接匹配 + 路径匹配 + 引擎处于播放态
    private func isPlaying(_ entry: FileEntry) -> Bool {
        guard let current = player.current else { return false }
        return current.connectionID == connection.id
            && current.path == entry.path
            && playerCore.isPlaying
    }

    /// 该文件项对应的阅读进度记录（同连接 + 同路径）；无记录返回 nil
    private func readingProgressRecord(for entry: FileEntry) -> ReadingProgress? {
        readingHistory.records.first {
            $0.connectionID == connectionID && $0.filePath == entry.path
        }
    }

    private enum SheetRoute: Identifiable {
        case move(Set<String>)
        case copy(Set<String>)
        case editText(FileEntry)
        case share(URL)
        case info(FileEntry)

        var id: String {
            switch self {
            case .move: return "move"
            case .copy: return "copy"
            case .editText(let entry): return "edit-\(entry.path)"
            case .share(let url): return "share-\(url.absoluteString)"
            case .info(let entry): return "info-\(entry.path)"
            }
        }
    }

    private struct ImagePreviewContext: Identifiable {
        let id = UUID()
        var images: [FileEntry]
        var index: Int
    }

    /// 全屏预览路由：图片预览与 HTML 网页预览共用一个 fullScreenCover（同一视图上叠多个会互相抢占）
    private enum FullScreenRoute: Identifiable {
        case images(ImagePreviewContext)
        case html(FileEntry)

        var id: String {
            switch self {
            case .images(let context): return "images-\(context.id.uuidString)"
            case .html(let entry): return "html-\(entry.path)"
            }
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            // 搜索框常驻视图树，仅用高度 + 透明度收起
            searchBar
                .frame(height: isSearchBarVisible ? searchBarHeight : 0, alignment: .top)
                .opacity(isSearchBarVisible ? 1 : 0)
                .clipped()
                .allowsHitTesting(isSearchBarVisible)

            content
        }
        .animation(.appQuick, value: isSearchBarVisible)
        .background(AppColors.pageBackground)
        // 主色：与设置等页一致（它们都逐页声明 `.tint(AppColors.primary)`）——不声明的话本页
        .tint(AppColors.primary)
        // 面包屑已移除：普通态标题显示当前目录名（根目录为连接名）
        .navigationTitle(navigationTitleText)
        .navigationBarTitleDisplayMode(.inline)
        // 多选态隐藏系统返回按钮：多选态左侧是纯文字的「全选 / 完成」，而系统返回按钮在 iOS 26 是
        .navigationBarBackButtonHidden(viewModel.isSelecting)
        .toolbar { toolbar }
        // iOS 26：右上角改由 UIKit 装到本页面的 `UINavigationItem` 上。
        .background {
            if !viewModel.isSelecting, usesUIKitTrailing {
                NavigationBarTrailingButtons(items: uikitTrailingButtons)
            }
        }
        // 底部覆盖层（多选操作栏 / 传输横幅 / 轻提示）
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Color.clear.frame(height: hasBottomOverlayContent ? Self.bottomOverlayReserve : 0)
        }
        .overlay(alignment: .bottom) { bottomOverlay }
        // 多选态隐藏全局页签栏：底部让给操作栏；退出多选或本页退场即恢复
        .onChange(of: viewModel.isSelecting) { bottomTabBarHidden.wrappedValue = $0 }
        .onAppear {
            bottomTabBarHidden.wrappedValue = viewModel.isSelecting   // 返回本页时按当前多选态校正
            // 防御：数据源路径与本页路径不一致，说明 SwiftUI 复用了上一位置的 @StateObject
            if viewModel.path != path {
                AppLogger.shared.log(
                    "路径不一致：页面 path=\(path) 数据源 path=\(viewModel.path)（\(viewModel.instanceTag)）",
                    level: .warn, module: "browse"
                )
            }
        }
        .onDisappear {
            bottomTabBarHidden.wrappedValue = false
        }
        .fileImporter(
            isPresented: $showImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            if case .success(let urls) = result {
                Task { await viewModel.upload(urls: urls) }
            }
        }
        .photosPicker(isPresented: $showPhotosPicker, selection: $photoSelection, matching: .any(of: [.images, .videos]))
        .onChange(of: photoSelection) { items in
            guard !items.isEmpty else { return }
            photoSelection = []
            Task {
                var imports: [PhotoImport] = []
                for item in items {
                    if let imported = try? await item.loadTransferable(type: PhotoImport.self) {
                        imports.append(imported)
                    }
                }
                await viewModel.upload(imports: imports)
            }
        }
        .sheet(item: $sheet) { route in
            switch route {
            case .move(let paths):
                DestinationPickerView(
                    title: "移动到", connections: availableConnections, initialConnectionID: connectionID
                ) { destination, dir in
                    Task {
                        // 移动前释放占用：待移动文件（含同名关联文件）正在播放时先停播，
                        // 否则播放器的周期/收尾上报会把进度写到已经不存在的旧路径上
                        await releasePlaybackIfNeeded(viewModel.moveTargets(for: paths))
                        await viewModel.move(paths: paths, to: destination, at: dir)
                    }
                }
            case .copy(let paths):
                DestinationPickerView(
                    title: "复制到", connections: availableConnections, initialConnectionID: connectionID
                ) { destination, dir in
                    Task { await viewModel.copy(paths: paths, to: destination, at: dir) }
                }
            case .editText(let entry):
                if let adapter = viewModel.storageAdapter {
                    TextFileEditorView(entry: entry, adapter: adapter) {
                        Task { await viewModel.refresh() }
                    }
                }
            case .share(let url):
                ActivityView(url: url)
                    .onDisappear { try? FileManager.default.removeItem(at: url) }
            case .info(let entry):
                FileInfoView(entry: entry, connection: connection, mediaType: mediaType(for: entry))
            }
        }
        .fullScreenCover(item: $fullScreen) { route in
            if let adapter = viewModel.storageAdapter {
                switch route {
                case .images(let context):
                    ImagePreviewView(images: context.images, initialIndex: context.index, adapter: adapter)
                case .html(let entry):
                    HTMLPreviewView(entry: entry, adapter: adapter)
                }
            }
        }
        .alert(
            "删除确认",
            isPresented: Binding(get: { deletingPaths != nil }, set: { if !$0 { deletingPaths = nil } })
        ) {
            Button("移入回收站", role: .destructive) {
                if let paths = deletingPaths {
                    // 开启「删除时移除同名文件」后，实际删除范围会大于选中项
                    let targets = viewModel.deleteTargets(for: paths)
                    // 方案 D：弹窗收起前先把「正在删除」挂到吐司上。
                    undoToast.beginWorking("正在删除 \(targets.count) 项…")
                    Task {
                        // 删除前释放占用：被删文件正在播放（含 mini）时先停播并等待串流会话注销
                        await releasePlaybackIfNeeded(targets)
                        do {
                            try await viewModel.delete(paths: targets)
                            undoToast.finish("已将 \(targets.count) 项移入回收站")
                        } catch let trashError as BrowseDirectoryViewModel.TrashError {
                            // 仅对未成功的剩余项分流处理
                            let remaining = targets.subtracting(trashError.movedToTrash)
                            if remaining.isEmpty {
                                // 全部都已在回收站（只是收尾步骤报错）：给结果，不让吐司空着消失
                                undoToast.finish("已将 \(trashError.movedToTrash.count) 项移入回收站")
                            } else if trashError.kind == .trashUnavailable {
                                // 回收站能力缺失 → 由降级弹窗接管提示，跳过吐司避免与弹窗重复
                                undoToast.dismiss()
                                forceDeleteReason = trashError.reason
                                forceDeletePaths = remaining
                            } else {
                                // 占用/网络等瞬时失败：稍后重试仍可移入回收站，不引导彻底删除
                                undoToast.dismiss()
                                let hint: String
                                switch trashError.kind {
                                case .busy:
                                    hint = "文件可能仍被占用或网络不稳，请稍后重试（仍会移入回收站）"
                                case .permanent:
                                    hint = "请检查文件权限或稍后重试"
                                case .trashUnavailable:
                                    hint = "请稍后重试"
                                }
                                let reason = trashError.reason.map { "（\($0)）" } ?? ""
                                viewModel.operationError = "删除失败 \(remaining.count) 项\(reason)。\(hint)"
                            }
                        } catch {
                            // 兜底：仅回收站能力缺失才引导彻底删除
                            undoToast.dismiss()
                            if BrowseDirectoryViewModel.classifyDeleteFailure(error) == .trashUnavailable {
                                forceDeleteReason = error.localizedDescription
                                forceDeletePaths = targets
                            } else {
                                viewModel.operationError = "删除失败：\(error.localizedDescription)。请稍后重试"
                            }
                        }
                    }
                }
                deletingPaths = nil
            }
            Button("取消", role: .cancel) { deletingPaths = nil }
        } message: {
            Text(deleteConfirmMessage)
        }
        .alert(
            "无法使用回收站",
            isPresented: Binding(
                get: { forceDeletePaths != nil },
                set: { if !$0 { forceDeletePaths = nil; forceDeleteReason = nil } }
            )
        ) {
            Button("彻底删除", role: .destructive) {
                if let paths = forceDeletePaths {
                    undoToast.beginWorking("正在彻底删除 \(paths.count) 项…")
                    Task {
                        // 兜底再释放一次占用：首轮 MOVE 可能正因占用失败，此时文件可能仍在播放
                        await releasePlaybackIfNeeded(paths)
                        // forceDelete 不抛错：失败原因写在 operationError，据此决定吐司收尾方式
                        viewModel.operationError = nil
                        await viewModel.forceDelete(paths: paths)
                        if viewModel.operationError == nil {
                            undoToast.finish("已彻底删除 \(paths.count) 项")
                        } else {
                            undoToast.dismiss()
                        }
                    }
                }
                forceDeletePaths = nil
            }
            Button("取消", role: .cancel) { forceDeletePaths = nil }
        } message: {
            Text(forceDeleteMessage)
        }
        .alert("重命名", isPresented: Binding(
            get: { renaming != nil },
            set: { if !$0 { renaming = nil } }
        )) {
            TextField("名称", text: $renameText)
            Button("确定") {
                if let entry = renaming {
                    Task { await viewModel.rename(entry, to: renameText) }
                }
                renaming = nil
            }
            Button("取消", role: .cancel) { renaming = nil }
        }
        .alert("新建文件夹", isPresented: $showNewFolder) {
            TextField("文件夹名称", text: $newFolderName)
            Button("创建") {
                Task { await viewModel.createFolder(named: newFolderName) }
            }
            Button("取消", role: .cancel) {}
        }
        .alert("提示", isPresented: Binding(
            get: { viewModel.operationError != nil },
            set: { if !$0 { viewModel.operationError = nil } }
        )) {
            Button("知道了", role: .cancel) { viewModel.operationError = nil }
        } message: {
            Text(viewModel.operationError ?? "")
        }
        .task {
            await viewModel.loadIfNeeded()
            readingHistory.reload()   // 首次进入时预载阅读进度（后续经 .playbackProgressDidChange 自动刷新）
        }
    }

    private var availableConnections: [Connection] {
        connections.isEmpty ? [connection] : connections
    }

 // MARK: - 内容区

    /// 搜索框自身高度估算（含上下内外边距）：作为下滑隐藏阈值
    private let searchBarHeight: CGFloat = 60

    /// 搜索框内胶囊自身高度：`searchBarHeight` 减去上下各 8pt 外边距。
    private var searchBarFieldHeight: CGFloat { searchBarHeight - 16 }

    @ViewBuilder
    private var content: some View {
        ScrollViewReader { scrollProxy in
            ScrollView {
                Group {
                    // 顶部零高探测器：滚动偏移通过 preference 上报，驱动搜索框显隐
                    GeometryReader { proxy in
                        Color.clear.preference(
                            key: BrowseScrollOffsetKey.self,
                            value: proxy.frame(in: .named("browseScroll")).minY
                        )
                    }
                    .frame(height: 0)

                    switch viewModel.state {
                    case .loading:
                        loadingState
                    case .failed(let message):
                        errorState(message)
                    case .empty:
                        emptyState
                    case .loaded:
                        if let adapter = viewModel.storageAdapter {
                            fileCollection(adapter: adapter)
                        }
                    }
                }
                // 点击空白区域收起左滑展开行
                .dismissSwipeRowOnBlankTap()
            }
            .coordinateSpace(name: "browseScroll")
            .refreshable { await viewModel.refresh() }
            .scrollDismissesKeyboard(.immediately)
            // 方案 A：末尾预留悬浮胶囊 + 12pt，滚到底时最后一个文件停在胶囊上方
            .reservedBottomChrome()
            .onPreferenceChange(BrowseScrollOffsetKey.self) { value in
                // 输入中不参与显隐：键盘弹出会改变可用高度并让偏移上报抖动
                guard !searchFieldFocused else { return }
                // 迟滞判定（避免阈值边界抖动 / 隐藏回弹）
                if value >= -1 {
                    if !showSearchBar { showSearchBar = true }
                } else if value < -searchBarHeight {
                    if showSearchBar { showSearchBar = false }
                }
            }
            // 「定位到原路径」：目标目录加载完成后滚动到目标文件
            .task(id: highlightScrollKey) {
                await scrollToHighlightIfNeeded(scrollProxy)
            }
        }
    }

    /// 滚动定位到「定位到原路径」目标文件
    private func scrollToHighlightIfNeeded(_ proxy: ScrollViewProxy) async {
        guard let target = highlightPath, viewModel.state == .loaded else { return }
        // 每次定位只清空一次遮挡目标的搜索词：`highlightScrollKey` 含展示条目数，
        // 搜索输入会让条目数变化并重启本任务，若每次都清空则输入第二个字符即被抹掉
        if let token = highlightToken, clearedSearchToken != token {
            clearedSearchToken = token
            if !viewModel.searchText.isEmpty,
               !viewModel.displayedEntries.contains(where: { $0.path == target }) {
                viewModel.searchText = ""
            }
        }
        // 正在搜索框输入时不滚动：避免条目数变化引发滚动位置被拉回目标
        guard !searchFieldFocused else { return }
        if let token = highlightToken {
            // 高亮续期：从「目标即将可见」起重新计满约 10s
            locator.keepAliveHighlight(token: token)
        }
        let delays: [UInt64] = [0, 120_000_000, 300_000_000, 600_000_000, 1_000_000_000]
        for (index, delay) in delays.enumerated() {
            if index > 0 {
                do { try await Task.sleep(nanoseconds: delay) } catch { return }
            }
            if Task.isCancelled { return }
            proxy.scrollTo(target, anchor: .center)
        }
    }

    /// 搜索框：位于导航栏与内容之间，仅在列表处于顶部时显示（下滑隐藏）
    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(AppColors.textSecondary)
            TextField("搜索当前目录", text: $viewModel.searchText)
                .font(.subheadline)
                .foregroundStyle(AppColors.textPrimary)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
                .focused($searchFieldFocused)
            if !viewModel.searchText.isEmpty {
                Button {
                    viewModel.searchText = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(AppColors.textSecondary)
                }
                .buttonStyle(.plain)
                .transition(.opacity)
            }
        }
        .padding(.horizontal, 12)
        // 固定胶囊高度（原为 .padding(.vertical, 12) 撑开）：键盘弹出使外层可用高度骤减时
        .frame(height: searchBarFieldHeight)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(AppColors.cardBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(AppColors.separator, lineWidth: 0.5)
                )
        )
        // 整条胶囊可点聚焦：此前只有 TextField 自身区域（去掉图标与内边距后不足一半宽）能唤起键盘
        .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .onTapGesture {
            guard !searchFieldFocused else { return }
            searchFieldFocused = true
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    private func fileCollection(adapter: StorageAdapter) -> some View {
        let items = viewModel.displayedEntries
        return Group {
            if items.isEmpty {
                VStack(spacing: 12) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 40))
                        .foregroundStyle(.secondary)
                    Text("没有匹配「\(viewModel.searchText)」的内容")
                        .foregroundStyle(AppColors.textSecondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 80)
            } else if viewModel.viewMode == .grid {
                gridView(items, adapter: adapter)
            } else {
                listView(items, adapter: adapter)
            }
        }
        .animation(.appQuick, value: viewModel.viewMode)
        // 底部覆盖层的占位由 safeAreaInset（固定高度）为 ScrollView 预留内容内边距
    }

    private func gridView(_ items: [FileEntry], adapter: StorageAdapter) -> some View {
        let progressMap = progressByPath
        let highlightTarget = highlightPath
        return LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 110, maximum: 160), spacing: 12)],
            spacing: 12
        ) {
            ForEach(items, id: \.path) { entry in
                FileGridCell(
                    entry: entry,
                    connection: connection,
                    adapter: adapter,
                    siblings: viewModel.entries,
                    highlighted: entry.path == highlightTarget,
                    isSelecting: viewModel.isSelecting,
                    isSelected: viewModel.selection?.contains(entry.path) ?? false,
                    progress: entry.isDir ? nil : progressMap[entry.path],
                    isPlaying: isPlaying(entry),
                    menuItems: contextMenuItems(for: entry),
                    onTap: { tap(entry) },
                    isComicEpub: viewModel.isComicEpub(entry)
                )
            }
        }
        .padding(12)
    }

    private func listView(_ items: [FileEntry], adapter: StorageAdapter) -> some View {
        let progressMap = progressByPath
        let highlightTarget = highlightPath
        return LazyVStack(spacing: 0) {
            ForEach(items, id: \.path) { entry in
                FileListRow(
                    entry: entry,
                    connection: connection,
                    adapter: adapter,
                    siblings: viewModel.entries,
                    highlighted: entry.path == highlightTarget,
                    isSelecting: viewModel.isSelecting,
                    isSelected: viewModel.selection?.contains(entry.path) ?? false,
                    progress: entry.isDir ? nil : progressMap[entry.path],
                    isPlaying: isPlaying(entry),
                    menuItems: contextMenuItems(for: entry),
                    onTap: { tap(entry) },
                    isComicEpub: viewModel.isComicEpub(entry),
                    // 左滑删除：左滑只露出按钮、点按才删除；多选态禁用
                    trailingSwipeActions: viewModel.isSelecting ? [] : [deleteSwipeAction(entry)]
                )
            }
        }
        .padding(.horizontal, 12)
    }

 // MARK: - 状态视图

    private var loadingState: some View {
        VStack(spacing: 12) {
            ProgressView()
            Text("正在加载…")
                .font(.subheadline)
                .foregroundStyle(AppColors.textSecondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 120)
    }

    private func errorState(_ message: String) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 40))
                .foregroundStyle(.secondary)
            Text("加载失败")
                .font(.headline)
                .foregroundStyle(AppColors.textPrimary)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(AppColors.textSecondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
            Button("重试") {
                Task { await viewModel.refresh() }
            }
            .buttonStyle(.borderedProminent)
            .tint(AppColors.primary)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 100)
    }

    private var emptyState: some View {
        VStack(spacing: 12) {
            Image(systemName: "folder")
                .font(.system(size: 40))
                .foregroundStyle(.secondary)
            Text("空文件夹")
                .foregroundStyle(AppColors.textSecondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 120)
    }

 // MARK: - 底部覆盖层（多选操作栏 / 传输横幅 / 轻提示）

    /// 底部覆盖层高度（供 safeAreaInset 为滚动内容预留空间）：多选操作栏 + 10pt 间距
    private static let bottomOverlayReserve: CGFloat = 64

    @ViewBuilder
    private var bottomOverlay: some View {
        VStack(spacing: 8) {
            if let transfer = viewModel.transfer {
                transferBanner(transfer)
            }
            if let toast = viewModel.toast {
                Text(toast)
                    .font(.caption)
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(.black.opacity(0.75))
                    .clipShape(Capsule())
                    .transition(.opacity)
            }
            // 左滑删除的撤销提示条
            UndoToastBar(state: undoToast)
            if viewModel.isSelecting {
                selectionBar
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        // 抬到全局底部装饰（悬浮页签栏 / mini 播放器）之上；无内容时高度为 0，不占空间
        .padding(.bottom, hasBottomOverlayContent ? bottomChromeHeight + 10 : 0)
        .animation(.appQuick, value: viewModel.isSelecting)
        .animation(.appQuick, value: viewModel.toast)
    }

    /// 底部覆盖层是否有内容（传输横幅 / 轻提示 / 撤销提示条 / 多选操作栏任一在场）
    private var hasBottomOverlayContent: Bool {
        viewModel.transfer != nil || viewModel.toast != nil
            || undoToast.item != nil || viewModel.isSelecting
    }

    private func transferBanner(_ progress: BrowseDirectoryViewModel.TransferProgress) -> some View {
        VStack(spacing: 6) {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text("\(progress.title) \(progress.current)/\(progress.total)：\(progress.fileName)")
                    .font(.caption)
                    .lineLimit(1)
            }
            if let fraction = progress.fraction {
                ProgressView(value: fraction)
                    .tint(AppColors.primary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(AppColors.cardBackground)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20).stroke(AppColors.cardBorder, lineWidth: 1))
        .shadow(color: .black.opacity(0.1), radius: 8, y: 3)
        .padding(.horizontal, 24)
    }

    /// 多选操作栏：移动/复制/重命名/下载/收藏/删除（等分布局，不超出手机屏幕）
    private var selectionBar: some View {
        let count = viewModel.selection?.count ?? 0
        return HStack(spacing: 0) {
            selectionButton("移动", symbol: "arrow.right.doc.on.clipboard", enabled: count > 0) {
                if let paths = viewModel.selection { sheet = .move(paths) }
            }
            selectionButton("复制", symbol: "doc.on.doc", enabled: count > 0) {
                if let paths = viewModel.selection { sheet = .copy(paths) }
            }
            // 图标用 square.and.pencil（21×20）而非 pencil（18×16）：与相邻图标视觉体量一致
            selectionButton("重命名", symbol: "square.and.pencil", enabled: count == 1) {
                if let path = viewModel.selection?.first, let entry = viewModel.entry(for: path) {
                    renameText = entry.name
                    renaming = entry
                }
            }
            selectionButton("下载", symbol: "arrow.down.circle", enabled: count > 0) {
                if let paths = viewModel.selection {
                    Task { await viewModel.downloadToLocal(paths: paths) }
                }
            }
            selectionButton("收藏", symbol: "star", enabled: count > 0) {
                if let paths = viewModel.selection { viewModel.favoriteSelected(paths) }
            }
            selectionButton("删除", symbol: "trash", enabled: count > 0, destructive: true) {
                deletingPaths = viewModel.selection
            }
        }
        .padding(.vertical, 8)
        .background(selectionBarBackground)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(AppColors.cardBorder, lineWidth: 1))
        .shadow(color: .black.opacity(0.12), radius: 12, y: 4)
        .padding(.horizontal, 12)
    }

    /// 多选操作栏背景：毛玻璃材质
    private var selectionBarBackground: some View {
        RoundedRectangle(cornerRadius: 14, style: .continuous)
            .fill(.ultraThinMaterial)
    }

    private func selectionButton(
        _ title: String, symbol: String, enabled: Bool,
        destructive: Bool = false, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(spacing: 3) {
                Image(systemName: symbol)
                    .font(.body)
                    // 固定图标槽高度：各 SF Symbol 固有尺寸不同
                    .frame(height: 24)
                Text(title)
                    .font(.caption2)
                    .lineLimit(1)
            }
            .foregroundStyle(enabled ? (destructive ? AppColors.destructive : AppColors.primary) : AppColors.textSecondary.opacity(0.5))
            .frame(maxWidth: .infinity)
        }
        .disabled(!enabled)
    }

 // MARK: - 工具栏

    /// iOS 26 起右上角交给 **UIKit**
    private var usesUIKitTrailing: Bool {
        if #available(iOS 26.0, *) { return true }
        return false
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        if viewModel.isSelecting {
            // 多选态系统返回按钮已隐藏（见 navigationBarBackButtonHidden）
            ToolbarItem(placement: .navigationBarLeading) {
                Button("全选") { viewModel.selectAll() }
            }
            ToolbarItem(placement: .navigationBarTrailing) {
                Button("完成") { viewModel.endSelection() }
                    .fontWeight(.semibold)
            }
        }
        // 常态：iOS 26 起右上角**一个字都不声明**（交给 UIKit，见 `usesUIKitTrailing`）
        if !viewModel.isSelecting, !usesUIKitTrailing {
            ToolbarItemGroup(placement: .navigationBarTrailing) {
                addButton
                overflowButton
            }
        }
    }

    /// iOS 26 的右上角两颗按钮：UIKit item 描述，挂在页面 body 的 `.background` 上
    private var uikitTrailingButtons: [NavigationBarTrailingButtons.Item] {
        [
            NavigationBarTrailingButtons.Item(symbol: "plus", accessibilityLabel: "添加") { anchor in
                popupMenu.show(items: addItems, anchor: anchor, style: .drawer)
            },
            NavigationBarTrailingButtons.Item(symbol: "ellipsis", accessibilityLabel: "更多操作") { anchor in
                popupMenu.show(items: overflowItems, anchor: anchor, style: .drawer)
            },
        ]
    }

    /// 右上角 ＋（上传文件 / 从相册上传 / 新建文件夹）——iOS 26 以下的 SwiftUI 版本。
    private var addButton: some View {
        ToolbarMenuButton(items: addItems, symbol: "plus", style: .drawer)
    }

    /// 右上角 …（多选 / 视图切换 / 排序 / 升降序 / 刷新）——同为底部抽屉
    private var overflowButton: some View {
        ToolbarMenuButton(items: overflowItems, style: .drawer)
    }

    /// ＋菜单：上传文件 / 从相册上传 / 新建文件夹
    private var addItems: [PopupMenuItem] {
        [
            PopupMenuItem(title: "上传文件", systemImage: "doc.badge.plus") {
                showImporter = true
            },
            PopupMenuItem(title: "从相册上传", systemImage: "photo.on.rectangle") {
                showPhotosPicker = true
            },
            PopupMenuItem(title: "新建文件夹", systemImage: "folder.badge.plus") {
                newFolderName = ""
                showNewFolder = true
            },
        ]
    }

    /// 右上角 … 菜单（圆角 + 弹出动画）：多选 / 视图切换 / 排序 / 升降序 / 刷新
    private var overflowItems: [PopupMenuItem] {
        var items: [PopupMenuItem] = [
            PopupMenuItem(title: "选择", systemImage: "checkmark.circle") {
                viewModel.selection = []
            },
            PopupMenuItem(
                title: viewModel.viewMode == .grid ? "列表视图" : "网格视图",
                systemImage: viewModel.viewMode == .grid ? BrowseViewMode.list.symbol : BrowseViewMode.grid.symbol
            ) {
                viewModel.viewMode = viewModel.viewMode == .grid ? .list : .grid
            },
        ]
        items.append(contentsOf: BrowseSortKey.allCases.map { key in
            PopupMenuItem(
                title: (viewModel.sortKey == key ? "✓ " : "") + "按" + key.displayName,
                systemImage: "arrow.up.arrow.down"
            ) {
                if viewModel.sortKey == key {
                    viewModel.sortAscending.toggle()
                } else {
                    viewModel.sortKey = key
                }
            }
        })
        items.append(PopupMenuItem(
            title: viewModel.sortAscending ? "✓ 升序" : "✓ 降序",
            systemImage: viewModel.sortAscending ? "chevron.up" : "chevron.down"
        ) {
            viewModel.sortAscending.toggle()
        })
        items.append(PopupMenuItem(title: "刷新", systemImage: "arrow.clockwise") {
            Task { await viewModel.refresh() }
        })
        return items
    }

 // MARK: - 操作菜单（长按 / 指针右键）

    /// 菜单与属性面板共用的媒体类型判定（epub 漫画预判参与）
    private func mediaType(for entry: FileEntry) -> MediaType {
        viewModel.isComicEpub(entry) ? .comic : MediaType.detect(ext: entry.ext)
    }

    private func contextMenuItems(for entry: FileEntry) -> [PopupMenuItem] {
        let type = mediaType(for: entry)
        var items: [PopupMenuItem] = [
            // 多选：置顶显示。从长按进入时默认勾选按住的那一项
            PopupMenuItem(title: "多选", systemImage: "checkmark.circle") {
                viewModel.selection = [entry.path]
            },
            PopupMenuItem(title: entry.isDir ? "进入" : "打开", systemImage: "arrow.right.circle") {
                tap(entry)
            },
        ]
        if type == .novel, entry.ext == "txt" {
            // txt 默认已走纯 txt 阅读器，这里提供「以小说阅读器打开」切换章节/进度阅读
            items.append(PopupMenuItem(title: "以小说阅读器打开", systemImage: "book") {
                novelReader.open(connection: connection, entry: entry)
            })
            items.append(PopupMenuItem(title: "在线编辑", systemImage: "square.and.pencil") {
                sheet = .editText(entry)
            })
        }
        // 手动覆盖（漫画识别策略 4）：epub 可强制以漫画阅读器打开
        if !entry.isDir, entry.ext == "epub", type != .comic {
            items.append(PopupMenuItem(title: "以漫画阅读打开", systemImage: "photo.stack") {
                comicReader.open(connection: connection, entry: entry)
            })
        }
        // 反向覆盖（策略 5）：epub 已判定为漫画时，可强制以小说阅读器打开
        if !entry.isDir, entry.ext == "epub", type == .comic {
            items.append(PopupMenuItem(title: "以小说阅读打开", systemImage: "book") {
                novelReader.open(connection: connection, entry: entry)
            })
        }
        if !entry.isDir,
           type == .subtitle || type == .other
            || (type == .archive && !ComicDetector.readableArchiveExtensions.contains(entry.ext)) {
            items.append(PopupMenuItem(title: "纯文本查看", systemImage: "doc.plaintext") {
                txtReader.open(connection: connection, entry: entry)
            })
        }
        // 属性：展示文件信息（长按菜单 → 属性，与阅读界面一致）
        items.append(PopupMenuItem(title: "属性", systemImage: "info.circle") {
            sheet = .info(entry)
        })
        items.append(PopupMenuItem(
            title: viewModel.favoritePaths.contains(entry.path) ? "取消收藏" : "收藏",
            systemImage: viewModel.favoritePaths.contains(entry.path) ? "star.fill" : "star"
        ) {
            viewModel.toggleFavorite(entry)
        })
        items.append(PopupMenuItem(title: "重命名", systemImage: "pencil") {
            renameText = entry.name
            renaming = entry
        })
        items.append(PopupMenuItem(title: "移动到…", systemImage: "arrow.right.doc.on.clipboard") {
            sheet = .move([entry.path])
        })
        items.append(PopupMenuItem(title: "复制到…", systemImage: "doc.on.doc") {
            sheet = .copy([entry.path])
        })
        if !entry.isDir {
            items.append(PopupMenuItem(title: "下载到本地", systemImage: "arrow.down.circle") {
                Task { await viewModel.downloadToLocal(paths: [entry.path]) }
            })
            items.append(PopupMenuItem(title: "存储到「文件」", systemImage: "folder") {
                Task {
                    do {
                        let url = try await viewModel.downloadToTemp(entry)
                        sheet = .share(url)
                    } catch {
                        viewModel.operationError = "准备文件失败：\(error.localizedDescription)"
                    }
                }
            })
            // 仅图片类型可保存到相册
            if type == .image {
                items.append(PopupMenuItem(title: "保存到相册", systemImage: "photo.on.rectangle") {
                    Task {
                        do {
                            try await viewModel.saveToPhotos(entry)
                        } catch {
                            viewModel.operationError = "保存到相册失败：\(error.localizedDescription)"
                        }
                    }
                })
            }
        }
        // 删除该文件的阅读进度（不影响源文件）：有记录即提供（含已看完 100% / 暂停在 mini 的文件）
        // —— 仅播放中不提供：进度每 5s 回写一次，删掉也立刻重建，没有意义
        if let record = readingProgressRecord(for: entry), !isPlaying(entry) {
            items.append(PopupMenuItem(title: "删除阅读进度", systemImage: "trash", destructive: true) {
                deleteReadingProgress(record)
            })
        }
        items.append(PopupMenuItem(title: "删除", systemImage: "trash", destructive: true) {
            deletingPaths = [entry.path]
        })
        return items
    }

 // MARK: - 交互

    /// 点击：多选模式下切换选中；否则打开
    private func tap(_ entry: FileEntry) {
        if viewModel.isSelecting {
            viewModel.toggleSelection(entry)
        } else {
            open(entry)
        }
    }

 // MARK: - 删除阅读进度

    /// 删除单个阅读进度（不影响源文件）：删前留快照，撤销即原样插回
    private func deleteReadingProgress(_ record: ReadingProgress) {
        guard let id = record.id else { return }
        readingHistory.remove(ids: [id])
        let name = record.title.isEmpty ? StoragePath.fileName(of: record.filePath) : record.title
        undoToast.show("已删除「\(name)」的阅读进度") {
            readingHistory.restore([record])
        }
    }

// MARK: - 左滑删除

    /// 左滑「删除」：图标 / 文案 / 语义色与长按菜单的「删除」项完全一致（`trash` + 系统红）。
    private func deleteSwipeAction(_ entry: FileEntry) -> SwipeAction {
        SwipeAction(title: "删除", systemImage: "trash") {
            Task { await swipeDelete(entry) }
        }
    }

    /// 左滑删除：先释放播放占用（刚播放完的文件服务端句柄可能未释放）
    private func swipeDelete(_ entry: FileEntry) async {
        // 方案 D：左滑同样先亮「正在删除」，完成后原地换成带撤销的结果文案
        undoToast.beginWorking("正在删除「\(entry.name)」…")
        // 开启「删除时移除同名文件」时，同名兄弟文件也会被移入回收站，需一并释放占用
        await releasePlaybackIfNeeded(viewModel.deleteTargets(for: [entry.path]))
        do {
            let receipt = try await viewModel.deleteToTrash(entry)
            let name = entry.name
            let count = receipt.items.count
            let message = count > 1
                ? "已将「\(name)」等 \(count) 项移入回收站"
                : "已将「\(name)」移入回收站"
            undoToast.finish(message) {
                Task { await viewModel.undoDeleteToTrash(receipt) }
            }
        } catch {
            undoToast.dismiss()
            let hint = BrowseDirectoryViewModel.classifyDeleteFailure(error) == .busy
                ? "文件可能仍被占用或网络不稳，请稍后重试（仍会移入回收站）"
                : "请稍后重试"
            viewModel.operationError = "删除失败：\(entry.name)（\(error.localizedDescription)）。\(hint)"
        }
    }

    private func open(_ entry: FileEntry) {
        if entry.isDir {
            navPath.append(BrowseLocation(connectionID: connectionID, path: entry.path))
            return
        }
        // 网页文件：直接弹全屏预览框渲染（不经内置浏览器页签）
        if HTMLPreviewView.supports(entry) {
            fullScreen = .html(entry)
            return
        }
        switch MediaType.detect(ext: entry.ext) {
        case .video, .audio:
            // 解析数据源（本地 file:// / 边下边播代理）+ 历史进度恢复
            player.play(connection: connection, entry: entry)
        case .image:
            // 纯图片预览（独立界面）：同目录图片自然序，定位到当前张
            let images = viewModel.entries
                .filter { !$0.isDir && MediaType.detect(ext: $0.ext) == .image }
                .sorted { $0.name.naturalCompare($1.name) == .orderedAscending }
            if let index = images.firstIndex(where: { $0.path == entry.path }) {
                fullScreen = .images(ImagePreviewContext(images: images, index: index))
            }
        case .novel:
            // txt 默认走纯 txt 阅读器（全文滚动）；epub 走小说阅读器（章节/进度）
            if entry.ext == "txt" {
                txtReader.open(connection: connection, entry: entry)
            } else if viewModel.isComicEpub(entry) {
                // 图集型 epub：直接走漫画阅读器，避免小说阅读器判定→转交的二次解包（策略 5）
                comicReader.open(connection: connection, entry: entry)
            } else {
                novelReader.open(connection: connection, entry: entry)
            }
        case .comic:
            // 漫画阅读器：先展示加载 UI，再后台解析归档（弱网不卡顿）+ 点击防抖
            comicReader.open(connection: connection, entry: entry)
        case .archive:
            // 压缩包：zip/rar 仍交给漫画阅读器（内容嗅探校验后再判定是否图集）
            if ComicDetector.readableArchiveExtensions.contains(entry.ext) {
                comicReader.open(connection: connection, entry: entry)
            } else {
                showUnsupportedMenu(entry)
            }
        case .subtitle, .other:
            showUnsupportedMenu(entry)
        }
    }

    /// 不支持直接预览的文件（如 .ini）：底部抽屉菜单 → 纯文本查看 / 下载（与长按菜单同款）
    private func showUnsupportedMenu(_ entry: FileEntry) {
        let items = [
            PopupMenuItem(title: "纯文本查看", systemImage: "doc.plaintext") {
                txtReader.open(connection: connection, entry: entry)
            },
            PopupMenuItem(title: "下载到本地", systemImage: "arrow.down.circle") {
                Task { await viewModel.downloadToLocal(paths: [entry.path]) }
            },
        ]
        popupMenu.show(items: items, style: .drawer)
    }
}
