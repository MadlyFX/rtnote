import AVFoundation
import SwiftUI

private enum ImagePickerRoute: String, Identifiable {
    case camera
    case library

    var id: String { rawValue }
}

enum MemoEditMode: Equatable {
    /// `seed` pre-fills title/body/tags for an explicit template, clip, or share flow.
    /// A regular create always starts blank.
    case create(notebookId: String, seed: CreateMemoSeed? = nil)
    case edit(memoId: String)
}

/// Asks iOS for a little more time to finish a save after leaving the app.
@MainActor
private final class BackgroundSaveTask {
    private var identifier: UIBackgroundTaskIdentifier = .invalid

    func begin() {
        identifier = UIApplication.shared.beginBackgroundTask(withName: "RTNoteEditorSave") { [weak self] in
            Task { @MainActor in self?.end() }
        }
    }

    func end() {
        guard identifier != .invalid else { return }
        UIApplication.shared.endBackgroundTask(identifier)
        identifier = .invalid
    }
}

/// Lets voice memo uploads that outlive an editor know whether it is still on screen.
/// Only read and written on the main thread.
private final class EditorPresenceGate {
    var isActive = true
}

enum MemoEditInitialFocus: Hashable {
    case body
    case bodyAt(TipTapBodyFocusTarget)
    case title

    var bodyFocusTarget: TipTapBodyFocusTarget? {
        if case let .bodyAt(target) = self { return target }
        return nil
    }
}

/// Android CreateMemoModal / rich-edit shell parity (createMemo* tokens).
struct MemoEditView: View {
    @Environment(AppEnvironment.self) private var env
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    let mode: MemoEditMode
    var initialFocus: MemoEditInitialFocus = .body
    var initialSharedImages: [ShareHandoffStore.SharedImage] = []
    var finishForIncomingShare = false
    /// "New voice memo": open the recorder as soon as the editor is ready.
    var startVoiceMemo = false
    /// When set (edit-from-detail), close by popping to the list under the cover first —
    /// never `dismiss()` onto a still-pushed detail page.
    var onLeaveToList: (() -> Void)? = nil
    /// Create path: called after commit so the workspace can refresh its list.
    var onCreateFinished: ((String) -> Void)? = nil

    @State private var viewModel = MemoEditViewModel()
    /// True after Back/Done commit starts — blocks late TipTap `change` from rewriting the
    /// `new` draft so the next create opens empty instead of the previous note body.
    /// False until `loadInitial` has filled title/body from mirror — prevents TipTap boot
    /// with empty defaults from overwriting a non-empty note via autosave / flush.
    /// Snapshot of body when edit opened (or last intentional load). Used to reject empty clobbers.
    @State private var showNotebookPicker = false
    @State private var showTagPicker = false
    @State private var showImageSourcePicker = false
    @State private var imagePickerRoute: ImagePickerRoute?
    @State private var isImportingImageBatch = false
    @State private var showCameraAccessAlert = false
    @State private var cameraAccessCanOpenSettings = false
    @State private var cameraAccessMessage = ""
    @State private var showUploadError = false
    @State private var showTemplatePicker = false
    @State private var showApplyTemplateConfirm = false
    @State private var pendingTemplateSeed: CreateMemoSeed?
    @State private var resourceTarget: ResourceTarget?
    @State private var didImportSharedImages = false
    @State private var initialShareImportFinished = false
    @State private var shareHandoffStarted = false
    @State private var didApplyInitialTitleFocus = false
    @State private var showVoiceMemoRecorder = false
    @State private var voiceMemoNotice: String?
    @State private var didAutoStartVoiceMemo = false
    @State private var didRetryPendingVoiceMemos = false
    @State private var uploadingVoiceMemoIds: Set<String> = []
    @State private var presenceGate = EditorPresenceGate()
    @State private var syncRequested = false
    @State private var saveError: String?
    @Environment(\.scenePhase) private var scenePhase
    @FocusState private var titleFocused: Bool

    private var title: String { get { viewModel.title } nonmutating set { viewModel.title = newValue } }
    private var tagsText: String { get { viewModel.tagsText } nonmutating set { viewModel.tagsText = newValue } }
    private var notebookId: String { get { viewModel.notebookId } nonmutating set { viewModel.notebookId = newValue } }
    private var contentMarkdown: String { get { viewModel.contentMarkdown } nonmutating set { viewModel.contentMarkdown = newValue } }
    private var contentJSON: String { get { viewModel.contentJSON } nonmutating set { viewModel.contentJSON = newValue } }
    private var expectedRevision: Int? { get { viewModel.expectedRevision } nonmutating set { viewModel.expectedRevision = newValue } }
    private var expectedContentHash: String? { get { viewModel.expectedContentHash } nonmutating set { viewModel.expectedContentHash = newValue } }
    private var memoId: String? { get { viewModel.memoId } nonmutating set { viewModel.memoId = newValue } }
    private var error: String? { get { viewModel.error } nonmutating set { viewModel.error = newValue } }
    private var editGeneration: UInt64 { get { viewModel.editGeneration } nonmutating set { viewModel.editGeneration = newValue } }
    private var isMaterializing: Bool { get { viewModel.isMaterializing } nonmutating set { viewModel.isMaterializing = newValue } }
    private var isDirty: Bool { get { viewModel.isDirty } nonmutating set { viewModel.isDirty = newValue } }
    private var isSaving: Bool { get { viewModel.isSaving } nonmutating set { viewModel.isSaving = newValue } }
    private var isCreating: Bool { get { viewModel.isCreating } nonmutating set { viewModel.isCreating = newValue } }
    private var isUploading: Bool { get { viewModel.isUploading || isImportingImageBatch } nonmutating set { viewModel.isUploading = newValue } }
    private var editorReady: Bool { get { viewModel.editorReady } nonmutating set { viewModel.editorReady = newValue } }
    private var suppressPersistence: Bool { get { viewModel.suppressPersistence } nonmutating set { viewModel.suppressPersistence = newValue } }
    private var contentHydrated: Bool { get { viewModel.contentHydrated } nonmutating set { viewModel.contentHydrated = newValue } }
    private var baselineMarkdown: String { get { viewModel.baselineMarkdown } nonmutating set { viewModel.baselineMarkdown = newValue } }

    var body: some View {
        ZStack {
            VStack(spacing: 0) {
                createHeader
                createMain
            }

            // Impossible-to-miss upload feedback (status chip alone was too easy to miss).
            if isUploading {
                Color.black.opacity(0.28)
                    .ignoresSafeArea()
                    .allowsHitTesting(true)
                VStack(spacing: 12) {
                    ProgressView()
                        .controlSize(.large)
                        .tint(.white)
                    Text(env.preferences.t("Uploading image…", zh: "正在上传图片…", pl: "Przesyłanie obrazu…"))
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.white)
                }
                .padding(24)
                .background(.ultraThinMaterial.opacity(0.9))
                .background(Color.black.opacity(0.55))
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .accessibilityIdentifier("createMemoUploadOverlay")
            }
        }
        .background(AppTheme.card.ignoresSafeArea())
        .accessibilityIdentifier(CreateMemoChrome.root)
        .sheet(isPresented: $showNotebookPicker) {
            EditNotebookPickerSheet(
                notebooks: availableNotebooks,
                selectedId: notebookId
            ) { id in
                notebookId = id
                markDirtyAndScheduleSave()
                showNotebookPicker = false
            }
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showTagPicker) {
            MemoTagPickerSheet(
                selectedTags: viewModel.tags
            ) { tags in
                tagsText = tags.joined(separator: ", ")
                markDirtyAndScheduleSave()
            }
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showTemplatePicker) {
            TemplatePickerSheet { seed in
                requestApplyTemplate(seed)
            }
        }
        .alert(
            env.preferences.t("Apply template?", zh: "应用模板？", pl: "Zastosować szablon?"),
            isPresented: $showApplyTemplateConfirm
        ) {
            Button(env.preferences.t("Cancel", zh: "取消", pl: "Anuluj"), role: .cancel) {
                pendingTemplateSeed = nil
            }
            Button(env.preferences.t("Replace", zh: "替换", pl: "Zastąp"), role: .destructive) {
                if let seed = pendingTemplateSeed {
                    applyTemplateSeed(seed)
                }
                pendingTemplateSeed = nil
            }
        } message: {
            Text(env.preferences.t("The current content will be replaced by the template.", zh: "当前内容将被模板内容替换。", pl: "Bieżąca treść zostanie zastąpiona szablonem."))
        }
        .sheet(item: $resourceTarget) { target in
            ResourceActionSheet(
                target: target,
                canMutate: {
                    if case .edit(let id) = mode { return !id.hasPrefix("local:") }
                    return false
                }(),
                onContentChanged: {
                    Task { await reloadAfterResourceChange() }
                }
            )
            .presentationDetents([.height(360), .medium])
            .presentationDragIndicator(.hidden)
        }
        .confirmationDialog(
            env.preferences.t("Add image", zh: "添加图片", pl: "Dodaj obraz"),
            isPresented: $showImageSourcePicker,
            titleVisibility: .visible
        ) {
            Button(env.preferences.t("Take photo", zh: "拍照", pl: "Zrób zdjęcie")) {
                scheduleCameraCapture()
            }
            Button(env.preferences.t("Choose from library", zh: "从相册选择", pl: "Wybierz z biblioteki")) {
                scheduleImagePicker(.library)
            }
            Button(env.preferences.t("Cancel", zh: "取消", pl: "Anuluj"), role: .cancel) {}
        } message: {
            Text(env.preferences.t("Take a new photo or choose an existing one", zh: "直接拍照或选择已有照片", pl: "Zrób nowe zdjęcie lub wybierz istniejące"))
        }
        // fullScreenCover avoids nested-sheet bugs when MemoEditView itself is already a fullScreenCover.
        // PHPicker + NSItemProvider (not SwiftUI PhotosPicker/Transferable) is the reliable path.
        .fullScreenCover(item: $imagePickerRoute) { route in
            Group {
                switch route {
                case .camera:
                    SystemCameraPicker(onFinish: handleImagePickerResult)
                case .library:
                    SystemImagePicker(onFinish: handleImagePickerResult)
                }
            }
            .ignoresSafeArea()
        }
        .sheet(isPresented: $showVoiceMemoRecorder) {
            VoiceMemoRecorderSheet(
                maxMinutes: env.preferences.voiceMemoMaxMinutes,
                filenamePrefix: env.preferences.t("Voice memo", zh: "语音备忘", ja: "ボイスメモ", pl: "Notatka głosowa")
            ) { recording in
                Task { await handleVoiceMemoRecording(recording) }
            }
            .presentationDetents([.medium])
            .presentationDragIndicator(.hidden)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { saveForBackground() }
            guard phase == .active, editorReady else { return }
            Task { await uploadPendingVoiceMemos() }
        }
        .alert(
            env.preferences.t("Unable to use camera", zh: "无法使用相机", pl: "Nie można użyć aparatu"),
            isPresented: $showCameraAccessAlert
        ) {
            Button(env.preferences.t("Cancel", zh: "取消", pl: "Anuluj"), role: .cancel) {}
            if cameraAccessCanOpenSettings {
                Button(env.preferences.t("Open settings", zh: "前往设置", pl: "Otwórz ustawienia")) {
                    guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
                    UIApplication.shared.open(url)
                }
            }
        } message: {
            Text(cameraAccessMessage)
        }
        .alert(
            env.preferences.t("Image upload failed", zh: "图片上传失败", pl: "Nie udało się przesłać obrazu"),
            isPresented: $showUploadError
        ) {
            Button(env.preferences.t("OK", zh: "好的", pl: "OK"), role: .cancel) {}
        } message: {
            Text(error ?? env.preferences.t("Please try again", zh: "请重试", pl: "Spróbuj ponownie"))
        }
        .task {
            await loadInitial()
            contentHydrated = true
            // Only TipTap's acknowledged content push may mark the body ready.
            try? await Task.sleep(nanoseconds: 800_000_000)
            if !Task.isCancelled, !editorReady {
                if initialFocus == .title {
                    focusTitleOnce()
                } else {
                    // One open-edit focus only (SharedTipTapRuntime also focuses once per document).
                    SharedTipTapRuntime.editor.focusBody()
                }
            }
            await importInitialSharedImagesIfNeeded()
            initialShareImportFinished = true
        }
        .onChange(of: canFinishForIncomingShare, initial: true) { _, ready in
            guard ready else { return }
            // Use the normal flush/commit path. Failure keeps the current cover
            // and queued shares intact; manual Done/Back can retry the save.
            shareHandoffStarted = true
            Task { await handleDone() }
        }
        .onAppear {
            presenceGate.isActive = true
        }
        .onDisappear {
            presenceGate.isActive = false
            viewModel.cancelScheduledSave()
            // Back / Done have already stored a create (suppressPersistence). This covers
            // edit sessions and covers dismissed without going through handleBack.
            if persistIfNeeded() {
                Task { await syncPersistedEdits() }
            }
        }
        .preferredColorScheme(env.preferences.colorScheme)
    }

    // MARK: - Header (createMemoHeader)

    private var canFinishForIncomingShare: Bool {
        isCreate && finishForIncomingShare && !shareHandoffStarted
            && contentHydrated && editorReady && initialShareImportFinished
            && !isUploading && !isMaterializing && !isCreating && !isSaving
            && error == nil && !showUploadError
    }

    private var createHeader: some View {
        HStack(spacing: 8) {
            Button {
                Task { await handleBack() }
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(busyChrome ? AppTheme.muted : AppTheme.title)
                    .frame(width: 38, height: 38)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(busyChrome)
            .accessibilityLabel(env.preferences.t("Back", zh: "返回", pl: "Wstecz"))
            .accessibilityIdentifier(CreateMemoChrome.back)

            Spacer(minLength: 0)

            HStack(spacing: 8) {
                Text(statusLabel)
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(saveStatus.isActive ? AppTheme.accentStrong : AppTheme.secondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(saveStatus.isActive ? AppTheme.accentSoft : AppTheme.searchFill)
                    .clipShape(Capsule())
                    .lineLimit(1)
                    .accessibilityIdentifier(CreateMemoChrome.status)

                if isCreate {
                    Button {
                        showTemplatePicker = true
                    } label: {
                        Text(env.preferences.t("Template", zh: "模板", pl: "Szablon"))
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(canUseTemplate ? AppTheme.title : AppTheme.secondary)
                            .frame(minHeight: 36)
                            .padding(.horizontal, 12)
                            .overlay(
                                Capsule().stroke(AppTheme.border, lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(!canUseTemplate)
                    .accessibilityLabel(env.preferences.t("Template", zh: "模板", pl: "Szablon"))
                    .accessibilityIdentifier(CreateMemoChrome.template)
                }

                Button {
                    Task { await handleDone() }
                } label: {
                    Group {
                        if isCreating || isSaving && isCreate {
                            ProgressView()
                                .controlSize(.small)
                                .tint(AppTheme.secondary)
                        } else {
                            Text(env.preferences.t("Done", zh: "完成", pl: "Gotowe"))
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(canSubmitDone ? Color.white : AppTheme.secondary)
                        }
                    }
                    .frame(minWidth: 58, minHeight: 36)
                    .padding(.horizontal, 12)
                    .background(canSubmitDone ? AppTheme.title : AppTheme.disabledFill)
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(!canSubmitDone)
                .accessibilityLabel(env.preferences.t("Done", zh: "完成", pl: "Gotowe"))
                .accessibilityIdentifier(CreateMemoChrome.done)
            }
            .accessibilityIdentifier(CreateMemoChrome.header)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(minHeight: 52)
        .background(AppTheme.card)
        .overlay(alignment: .bottom) {
            Rectangle().fill(AppTheme.cardBorder).frame(height: 1)
        }
        .accessibilityIdentifier(CreateMemoChrome.header)
    }

    // MARK: - Main (createMemoMain)

    private var createMain: some View {
        VStack(alignment: .leading, spacing: 0) {
            TextField(
                env.preferences.t("Untitled note", zh: "无标题笔记", pl: "Notatka bez tytułu"),
                text: Binding(
                    get: { viewModel.title },
                    set: { viewModel.title = $0 }
                )
            )
            .font(.system(size: 28, weight: .heavy))
            .foregroundStyle(AppTheme.title)
            .textFieldStyle(.plain)
            .focused($titleFocused)
            .padding(.top, 14)
            .padding(.bottom, 8)
            .onChange(of: title) { _, _ in markDirtyAndScheduleSave() }
            .accessibilityLabel(env.preferences.t("Note title", zh: "笔记标题", pl: "Tytuł notatki"))
            .accessibilityIdentifier(CreateMemoChrome.title)

            HStack(spacing: 10) {
                Button {
                    showNotebookPicker = true
                } label: {
                    HStack(spacing: 3) {
                        Text(selectedNotebookName)
                            .font(.system(size: 15, weight: .bold))
                            .foregroundStyle(AppTheme.secondary)
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(AppTheme.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)
                .frame(maxWidth: 160, alignment: .leading)
                .frame(minHeight: 30)
                .layoutPriority(1)
                .accessibilityLabel(env.preferences.t("Notebook", zh: "所在笔记本", pl: "Notatnik"))
                .accessibilityIdentifier(CreateMemoChrome.notebook)

                Button {
                    Task {
                        await pullEditorSnapshotIfPossible()
                        showTagPicker = true
                    }
                } label: {
                    HStack(spacing: 6) {
                        Text(viewModel.tags.isEmpty
                             ? env.preferences.t("Add tags", zh: "添加标签", pl: "Dodaj tagi")
                             : viewModel.tags.map { "#\($0)" }.joined(separator: ", "))
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .font(.system(size: 15))
                    .foregroundStyle(viewModel.tags.isEmpty ? AppTheme.muted : AppTheme.secondary)
                    .frame(minHeight: 36)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(env.preferences.t("Tags", zh: "笔记标签", pl: "Tagi"))
                .accessibilityIdentifier(CreateMemoChrome.tags)
            }
            .frame(minHeight: 40)
            .accessibilityIdentifier(CreateMemoChrome.metaRow)

            ZStack {
                // Mount TipTap only after local body is loaded — shared WebView must not
                // receive empty defaults first (that used to autosave-wipe demo notes).
                if contentHydrated {
                    TipTapWebView(
                        mode: .editor,
                        documentJSON: contentJSON,
                        markdown: contentMarkdown,
                        baseURL: env.session.session.map { URL(string: $0.baseUrl) } ?? nil,
                        token: env.session.session?.token,
                        locale: env.preferences.apiLocale,
                        theme: colorScheme == .dark ? "dark" : "light",
                        placeholder: env.preferences.t("Start writing…", zh: "开始输入…", pl: "Zacznij pisać…"),
                        shouldAutoFocusBody: initialFocus != .title,
                        bodyFocusTarget: initialFocus.bodyFocusTarget,
                        onChange: { md, json in
                            guard contentHydrated, !suppressPersistence else { return }
                            // Accept the JSON and Markdown emitted by the same TipTap transaction.
                            // Native code only falls back to its compatibility serializer when the
                            // editor cannot provide Markdown at all.
                            viewModel.applyEditorPayload(markdown: md, json: json)
                            if !isUploading {
                                markDirtyAndScheduleSave()
                            } else {
                                isDirty = true
                            }
                        },
                        onResourcePress: { target in
                            resourceTarget = target
                        },
                        onImagePreview: nil,
                        onPickImage: {
                            guard !isUploading else { return }
                            UIApplication.shared.sendAction(
                                #selector(UIResponder.resignFirstResponder),
                                to: nil,
                                from: nil,
                                for: nil
                            )
                            error = nil
                            showImageSourcePicker = true
                        },
                        onRecordVoiceMemo: {
                            guard !isUploading, !showVoiceMemoRecorder else { return }
                            UIApplication.shared.sendAction(
                                #selector(UIResponder.resignFirstResponder),
                                to: nil,
                                from: nil,
                                for: nil
                            )
                            showVoiceMemoRecorder = true
                        },
                        onSearchResult: nil,
                        onBodyReady: {
                            // Do not focusEnd here — bodyReady also fires on typing re-binds.
                            // Open-edit focus is owned by SharedTipTapRuntime (once per document).
                            editorReady = true
                            if initialFocus == .title {
                                focusTitleOnce()
                            }
                            if startVoiceMemo, !didAutoStartVoiceMemo {
                                didAutoStartVoiceMemo = true
                                showVoiceMemoRecorder = true
                            }
                            if !didRetryPendingVoiceMemos {
                                didRetryPendingVoiceMemos = true
                                Task { await uploadPendingVoiceMemos() }
                            }
                        },
                        schemaVersion: viewModel.schemaVersion
                    )
                    .opacity(1)
                }

                if !editorReady || !contentHydrated {
                    VStack(spacing: 10) {
                        ProgressView()
                            .tint(AppTheme.title)
                        Text(env.preferences.t("Starting local editor", zh: "正在启动本地编辑器", pl: "Uruchamianie lokalnego edytora"))
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(AppTheme.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(AppTheme.card)
                    .allowsHitTesting(false)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(AppTheme.card)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(AppTheme.border, lineWidth: 1)
            )
            .padding(.top, 4)
            .padding(.horizontal, -4)
            .accessibilityIdentifier(CreateMemoChrome.editorFrame)

            if let error {
                Text(error)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(AppTheme.danger)
                    .padding(.top, 8)
            }
            if let voiceMemoNotice {
                Text(voiceMemoNotice)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(AppTheme.secondary)
                    .padding(.top, 8)
                    .accessibilityIdentifier("voiceMemoNotice")
            }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }

    // MARK: - Image source

    private func scheduleImagePicker(_ route: ImagePickerRoute) {
        Task { @MainActor in
            // Let the confirmation dialog finish dismissing before presenting UIKit.
            try? await Task.sleep(nanoseconds: 150_000_000)
            guard !Task.isCancelled else { return }
            imagePickerRoute = route
        }
    }

    private func scheduleCameraCapture() {
        Task { @MainActor in
            // Permission prompts and full-screen covers must not race the source dialog dismissal.
            try? await Task.sleep(nanoseconds: 150_000_000)
            guard !Task.isCancelled else { return }
            beginCameraCapture()
        }
    }

    @MainActor
    private func beginCameraCapture() {
        let status = AVCaptureDevice.authorizationStatus(for: .video)
        switch CameraCaptureAccess.nextStep(
            isCameraAvailable: SystemCameraPicker.isAvailable,
            authorizationStatus: status
        ) {
        case .openCamera:
            imagePickerRoute = .camera
        case .requestPermission:
            Task {
                let granted = await AVCaptureDevice.requestAccess(for: .video)
                await MainActor.run {
                    if granted {
                        imagePickerRoute = .camera
                    } else {
                        showCameraSettingsAlert()
                    }
                }
            }
        case .showSettings:
            showCameraSettingsAlert()
        case .unavailable:
            cameraAccessCanOpenSettings = false
            cameraAccessMessage = env.preferences.t(
                "This device does not have an available camera.",
                zh: "此设备没有可用相机。",
                pl: "To urządzenie nie ma dostępnego aparatu."
            )
            showCameraAccessAlert = true
        }
    }

    @MainActor
    private func showCameraSettingsAlert() {
        cameraAccessCanOpenSettings = true
        cameraAccessMessage = env.preferences.t(
            "Open system settings and allow RTNote to use the camera, then try again.",
            zh: "请前往系统设置，允许 RTNote 使用相机后再试。",
            pl: "Otwórz ustawienia systemu i zezwól RTNote na używanie aparatu, a następnie spróbuj ponownie."
        )
        showCameraAccessAlert = true
    }

    @MainActor
    private func handleImagePickerResult(_ result: ImagePickerResult) {
        imagePickerRoute = nil
        switch result {
        case .cancelled:
            break
        case .failed(let message):
            error = message
            showUploadError = true
        case .picked(let data, let filename):
            Task { _ = await insertImageData(data, filename: filename) }
        case .pickedImages(let images):
            Task { await insertImageBatch(images) }
        }
    }

    // MARK: - Derived state

    private var isCreate: Bool {
        if case .create = mode { return true }
        return false
    }

    private var busyChrome: Bool {
        isCreating || isUploading
    }

    private var saveStatus: CreateSaveStatus {
        CreateSaveStatus.derive(
            editorReady: editorReady,
            isDirty: isDirty,
            isSaving: isSaving,
            isCreating: isCreating,
            isUploading: isUploading,
            hasError: error != nil
        )
    }

    private var statusLabel: String {
        saveStatus.label(in: env.preferences.uiLanguage)
    }

    private var canSubmitDone: Bool {
        if isCreate {
            return !notebookId.isEmpty && !isCreating && !isUploading
        }
        return !isSaving && !isUploading && editorReady
    }

    private var canUseTemplate: Bool {
        isCreate && !isCreating && !isUploading
    }

    private var availableNotebooks: [Notebook] {
        (try? env.mirror.listNotebooks(scope: env.session.dataScope ?? "")) ?? []
    }

    private var selectedNotebookName: String {
        if let name = availableNotebooks.first(where: { $0.id == notebookId })?.name {
            return name
        }
        return env.preferences.t("Choose notebook", zh: "选择笔记本", pl: "Wybierz notatnik")
    }

    private var tags: [String] {
        viewModel.tags
    }

    // MARK: - Actions

    private func markDirtyAndScheduleSave() {
        viewModel.markDirty()
        guard !suppressPersistence, !isUploading else { return }
        scheduleSave()
    }

    private func requestApplyTemplate(_ seed: CreateMemoSeed) {
        let current = CreateMemoSeed(title: title, contentMarkdown: contentMarkdown, tagsText: tagsText)
        if current.hasContent {
            pendingTemplateSeed = seed
            showApplyTemplateConfirm = true
            return
        }
        applyTemplateSeed(seed)
    }

    private func applyTemplateSeed(_ seed: CreateMemoSeed) {
        title = seed.title
        tagsText = seed.tagsText
        contentMarkdown = seed.contentMarkdown
        // Empty stub JSON forces TipTapContentSource to open from markdown structure.
        contentJSON = MemoEditViewModel.emptyDocJSON
        viewModel.schemaVersion = nil
        baselineMarkdown = seed.contentMarkdown
        editorReady = false
        markDirtyAndScheduleSave()
        // Re-push body into the shared editor runtime.
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 50_000_000)
            SharedTipTapRuntime.editor.focusEnd()
        }
    }

    private func handleBack() async {
        // Android CreateMemoModal `requestClose`: flush editor then always run createMutation.
        // Text-only create must mint a local:/server memo + clear the new-note draft so:
        // 1) the note appears in the list, 2) the next "New note" opens empty.
        if isCreate {
            if busyChrome { return }
            await pullEditorSnapshotIfPossible()
            await commitCreate()
        } else {
            await flushPending()
            leaveEditor()
        }
    }

    private func handleDone() async {
        await pullEditorSnapshotIfPossible()
        if isCreate {
            await commitCreate()
        } else {
            await flushPending()
            leaveEditor()
        }
    }

    /// Edit-from-detail: parent pops path then clears the cover so list is revealed.
    /// Create / other hosts: standard environment dismiss.
    private func leaveEditor() {
        if let onLeaveToList {
            onLeaveToList()
        } else {
            dismiss()
        }
    }

    /// Pull markdown/JSON from TipTap so saves don't race the async change bridge.
    private func pullEditorSnapshotIfPossible() async {
        guard let snap = await SharedTipTapRuntime.editor.snapshotContent() else { return }
        viewModel.applyEditorPayload(markdown: snap.markdown, json: snap.json)
    }

    private func loadInitial() async {
        guard let scope = env.session.dataScope else { return }
        switch mode {
        case .create(let nb, let seed):
            // A regular create must never inherit state from the previous create
            // session. Clear both in-memory fields and any legacy persisted draft.
            title = ""
            tagsText = ""
            contentMarkdown = ""
            contentJSON = MemoEditViewModel.emptyDocJSON
            // A template or clip seed opens from Markdown; never inherit the
            // previous note's schema version.
            viewModel.schemaVersion = nil
            notebookId = nb
            memoId = nil
            expectedRevision = nil
            expectedContentHash = nil
            try? env.drafts.clear(scope: scope, key: DraftRepository.newKey)
            if let seed {
                // Only explicit template / clip / share input may prefill a create.
                title = seed.title
                tagsText = seed.tagsText
                contentMarkdown = seed.contentMarkdown
                contentJSON = MemoEditViewModel.emptyDocJSON
            }
            baselineMarkdown = contentMarkdown
        case .edit(let id):
            memoId = id
            // Prefer mirror body over a stale empty draft that could wipe the note.
            if let memo = try? env.mirror.resolveMemo(scope: scope, id: id) {
                title = memo.title ?? ""
                tagsText = memo.tags.joined(separator: ", ")
                contentMarkdown = memo.contentMarkdown
                contentJSON = (try? memo.contentJson.jsonString()) ?? contentJSON
                viewModel.schemaVersion = memo.schemaVersion
                notebookId = memo.notebookId
                expectedRevision = memo.revision
                expectedContentHash = memo.contentHash
                memoId = memo.id
                // Overlay draft only when it still has body (or memo was already empty).
                if let draft = try? env.drafts.read(scope: scope, key: DraftRepository.memoKey(id)) {
                    let draftBody = draft.contentMarkdown.trimmingCharacters(in: .whitespacesAndNewlines)
                    let memoBody = memo.contentMarkdown.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !draftBody.isEmpty || memoBody.isEmpty {
                        title = draft.title
                        tagsText = draft.tagsText
                        contentMarkdown = draft.contentMarkdown
                        contentJSON = draft.contentJson ?? contentJSON
                        if !draft.notebookId.isEmpty { notebookId = draft.notebookId }
                        expectedRevision = draft.expectedRevision ?? expectedRevision
                    }
                }
            } else if let draft = try? env.drafts.read(scope: scope, key: DraftRepository.memoKey(id)) {
                title = draft.title
                tagsText = draft.tagsText
                contentMarkdown = draft.contentMarkdown
                contentJSON = draft.contentJson ?? contentJSON
                notebookId = draft.notebookId
                expectedRevision = draft.expectedRevision
            }
            baselineMarkdown = contentMarkdown
        }
    }

    private func focusTitleOnce() {
        guard !didApplyInitialTitleFocus else { return }
        didApplyInitialTitleFocus = true
        titleFocused = true
    }

    /// After server-side rename/delete, pull the latest memo body into the editor.
    private func reloadAfterResourceChange() async {
        guard case .edit(let id) = mode, let scope = env.session.dataScope else { return }
        // Prefer live server copy when online.
        if let remote = try? await env.session.client.getMemo(id: id) {
            try? env.mirror.upsertMemo(scope: scope, memo: remote)
            title = remote.title ?? ""
            tagsText = remote.tags.joined(separator: ", ")
            contentMarkdown = remote.contentMarkdown
            contentJSON = (try? remote.contentJson.jsonString()) ?? contentJSON
            viewModel.schemaVersion = remote.schemaVersion
            expectedRevision = remote.revision
            expectedContentHash = remote.contentHash
            baselineMarkdown = contentMarkdown
            return
        }
        if let memo = try? env.mirror.resolveMemo(scope: scope, id: id) {
            title = memo.title ?? ""
            tagsText = memo.tags.joined(separator: ", ")
            contentMarkdown = memo.contentMarkdown
            contentJSON = (try? memo.contentJson.jsonString()) ?? contentJSON
            viewModel.schemaVersion = memo.schemaVersion
            expectedRevision = memo.revision
            expectedContentHash = memo.contentHash
            baselineMarkdown = contentMarkdown
        }
    }

    private func scheduleSave() {
        viewModel.scheduleSave {
            await persistDraftOrQueue()
        }
    }

    private func persistDraftOrQueue() async {
        if persistIfNeeded() {
            await syncPersistedEdits()
        }
    }

    /// Store unsaved content on this device now. Never waits for the network, so it is
    /// safe while a sync is running or the app is about to be suspended.
    /// - Parameter force: store a new note even when it is blank.
    /// - Returns: whether something was stored.
    private func persistIfNeeded(force: Bool = false) -> Bool {
        guard let scope = env.session.dataScope else { return false }
        guard contentHydrated, !suppressPersistence, !notebookId.isEmpty else { return false }
        let isNew = isCreate && memoId == nil
        if !force {
            // A template or clip is worth keeping before its first edit; a blank note never is.
            guard isNew ? viewModel.hasPersistableCreateContent() : isDirty else {
                if isNew { isDirty = false }
                return false
            }
        }
        // Last chance: only backfill Markdown when the editor supplied none. Never replace
        // valid TipTap Markdown with the intentionally limited native compatibility serializer.
        viewModel.reconcileMarkdownWithJSON()
        if viewModel.wouldClobberNonEmptyBody(isCreate: isCreate) {
            NSLog(
                "MemoEditView: skip persist — refusing body clobber baseText=%d nextText=%d",
                EditorContentCodec.plainTextFromMarkdown(baselineMarkdown).count,
                EditorContentCodec.plainText(markdown: contentMarkdown, json: contentJSON).count
            )
            isDirty = false
            return false
        }
        // Server base before this save; commit reads the same one from the mirror.
        let base = memoId.flatMap { try? env.mirror.resolveMemo(scope: scope, id: $0) }
        if !isCreate, base == nil {
            NSLog("MemoEditView persist: mirror miss for %@", memoId ?? "")
            return false
        }
        let now = RTNoteDate.nowString()
        do {
            let outcome = try MemoCreateCommit.commit(
                scope: scope,
                memoId: memoId,
                expectedRevision: expectedRevision,
                expectedContentHash: expectedContentHash,
                notebookId: notebookId,
                title: title,
                contentMarkdown: contentMarkdown,
                contentJSON: contentJSON,
                tags: tags,
                mirror: env.mirror,
                outbox: env.outbox,
                drafts: env.drafts,
                now: now
            )
            switch outcome {
            case .createdLocal(let id), .updatedMaterialized(let id):
                memoId = id
            }
        } catch {
            // Stay dirty: the next edit, Done or leaving the app tries again.
            NSLog("MemoEditView persist failed: %@", error.localizedDescription)
            saveError = error.localizedDescription
            self.error = saveError
            return false
        }
        if let base {
            expectedRevision = base.revision
            expectedContentHash = base.contentHash
        }
        if !isCreate, let memoId {
            try? env.drafts.write(
                scope: scope,
                draft: viewModel.makeDraft(
                    key: DraftRepository.memoKey(memoId),
                    expectedRevision: expectedRevision,
                    updatedAt: now
                )
            )
        }
        isDirty = false
        if saveError != nil {
            if error == saveError { error = nil }
            saveError = nil
        }
        NSLog("MemoEditView persist memo=%@ mdLen=%d", memoId ?? "", contentMarkdown.count)
        return true
    }

    /// Send stored edits. A save during a running sync asks for one more pass.
    private func syncPersistedEdits() async {
        syncRequested = true
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        while syncRequested {
            syncRequested = false
            await env.runSyncCycle()
        }
        // Refresh base from mirror after flush so the next keystroke doesn't reuse a dead revision.
        if let scope = env.session.dataScope, let id = memoId,
           let refreshed = try? env.mirror.resolveMemo(scope: scope, id: id)
        {
            memoId = refreshed.id
            expectedRevision = refreshed.revision
            expectedContentHash = refreshed.contentHash
            // Once nothing is queued, a leftover draft would hide later edits from other devices.
            if !isDirty, let items = try? env.outbox.listItems(scope: scope),
               !items.contains(where: { $0.memoId == refreshed.id })
            {
                try? env.drafts.clear(scope: scope, key: DraftRepository.memoKey(refreshed.id))
            }
        }
    }

    /// iOS may suspend or kill the app right after this. Store what is known at once, then
    /// use the remaining time to read the editor once more and sync. Safe during an image
    /// upload or voice memo: every save goes to the same note.
    private func saveForBackground() {
        let persisted = persistIfNeeded()
        let backgroundTask = BackgroundSaveTask()
        backgroundTask.begin()
        Task { @MainActor in
            defer { backgroundTask.end() }
            // The editor is shared: once this one is closed it may show another note.
            if presenceGate.isActive, contentHydrated, !suppressPersistence {
                let previousJSON = contentJSON
                await pullEditorSnapshotIfPossible()
                // Before the first edit a difference is only the editor normalizing the note.
                if editGeneration > 0, contentJSON != previousJSON {
                    viewModel.markDirty()
                }
            }
            if persistIfNeeded() || persisted {
                await syncPersistedEdits()
            }
        }
    }

    private func commitCreate() async {
        guard let scope = env.session.dataScope else { return }
        guard !notebookId.isEmpty else {
            error = env.preferences.t("Choose a notebook", zh: "请选择笔记本", pl: "Wybierz notatnik")
            return
        }
        guard let finishedId = await viewModel.performCreateCommit(operation: {
            // Android createMutation: if image materialize already created a server memo,
            // Done/Back updates that memo — never mint a second local: create.
            let outcome = try MemoCreateCommit.commit(
                scope: scope,
                memoId: memoId,
                expectedRevision: expectedRevision,
                expectedContentHash: expectedContentHash,
                notebookId: notebookId,
                title: title,
                untitledTitle: MemoTitle.defaultTitle,
                contentMarkdown: contentMarkdown,
                contentJSON: contentJSON,
                tags: tags,
                mirror: env.mirror,
                outbox: env.outbox,
                drafts: env.drafts
            )
            switch outcome {
            case .createdLocal(let id), .updatedMaterialized(let id):
                memoId = id
            }
            // Prefer mirror id after sync (create may remap local: → server id).
            var resolvedFinishedId = memoId!
            // Belt-and-suspenders: clear create draft again after commit (race with in-flight write).
            try? env.drafts.clear(scope: scope, key: DraftRepository.newKey)
            await env.runSyncCycle()
            if let id = memoId, let refreshed = try? env.mirror.resolveMemo(scope: scope, id: id) {
                expectedRevision = refreshed.revision
                expectedContentHash = refreshed.contentHash
                memoId = refreshed.id
                resolvedFinishedId = refreshed.id
            }
            // Clear again after sync — materialize/persist paths may have re-touched `new`.
            try? env.drafts.clear(scope: scope, key: DraftRepository.newKey)
            return resolvedFinishedId
        }) else { return }
        onCreateFinished?(finishedId)
        // Create modal sits on the list already; WorkspaceView reloads on cover dismiss.
        dismiss()
    }

    private func flushPending() async {
        await drainPendingSave()
        await env.runSyncCycle()
    }

    /// Wait for an in-flight autosave before forcing the latest editor generation to disk.
    private func drainPendingSave() async {
        await viewModel.drainScheduledSave {
            await persistDraftOrQueue()
        }
    }

    /// K24 materialize: ensure a server memo id before image upload.
    private func materializeForImage() async throws -> String {
        if let memoId, !memoId.hasPrefix("local:") {
            return memoId
        }
        guard let scope = env.session.dataScope else {
            throw APIError(status: 0, code: nil, message: env.preferences.t("Not signed in", zh: "未登录", pl: "Nie zalogowano"))
        }
        isMaterializing = true
        defer { isMaterializing = false }

        // Capture latest editor body before storing the note (avoid stale empty markdown).
        await pullEditorSnapshotIfPossible()
        if notebookId.isEmpty { notebookId = availableNotebooks.first?.id ?? "" }
        // Only the outbox creates notes on the server. A direct create here could race it
        // and leave a duplicate. Offline, the note stays queued on this device.
        _ = persistIfNeeded(force: true)
        await env.runSyncCycle()
        if let id = memoId, let resolved = try env.mirror.resolveMemo(scope: scope, id: id),
           !resolved.id.hasPrefix("local:")
        {
            memoId = resolved.id
            expectedRevision = resolved.revision
            expectedContentHash = resolved.contentHash
            return resolved.id
        }
        throw APIError(
            status: 0,
            code: nil,
            message: env.preferences.t(
                "Cannot reach the instance right now. Try again later.",
                zh: "当前无法连接实例，请稍后重试",
                pl: "Nie można teraz połączyć się z instancją. Spróbuj ponownie później."
            )
        )
    }

    /// Upload bytes from the system PHPicker and insert into TipTap.
    private func insertImageBatch(_ images: [(data: Data, filename: String)]) async {
        guard !isUploading, !images.isEmpty else { return }
        isImportingImageBatch = true
        var sources: [String] = []
        for image in images {
            let succeeded = await insertImageData(image.data, filename: image.filename) { sources.append($0) }
            if !succeeded { break }
        }
        if !sources.isEmpty {
            _ = await SharedTipTapRuntime.editor.groupImages(sources: sources)
            await pullEditorSnapshotIfPossible()
        }
        isImportingImageBatch = false
        if !sources.isEmpty {
            editGeneration &+= 1
            isDirty = true
            await drainPendingSave()
        }
    }

    private func insertImageData(_ data: Data, filename: String, onInserted: ((String) -> Void)? = nil) async -> Bool {
        let succeeded = await viewModel.performUpload {
            NSLog("MemoEditView insertImageData: start bytes=%d name=%@", data.count, filename)
            let compress = env.preferences.useCompression
                && TipTapResourceLoader.sniffImageMime(data) != "image/svg+xml"
            let prepared = compress
                ? ImageCompressor.compressIfNeeded(data) // Android parity: WebP @ 0.82, max edge 2560
                : Self.preparedUpload(from: data, preferredName: filename)
            NSLog(
                "MemoEditView insertImageData: start=%d → prepared=%d mime=%@ file=%@ compress=%d",
                data.count,
                prepared.data.count,
                prepared.mimeType,
                prepared.filename,
                compress ? 1 : 0
            )
            let serverId = try await materializeForImage()
            NSLog("MemoEditView insertImageData: memoId=%@", serverId)
            let resource = try await env.session.client.uploadMemoResource(
                memoId: serverId,
                filename: prepared.filename,
                mimeType: prepared.mimeType,
                data: prepared.data
            )
            NSLog("MemoEditView insertImageData: uploaded resourceId=%@ url=%@", resource.id, resource.url)
            // Prefer protected relative path so hydrate + menus work offline/online.
            let imageSrc: String = {
                if resource.url.contains("/api/v1/resources/") {
                    return ResourceCache.normalizeProtectedResourcePath(
                        resource.url,
                        baseURL: env.session.session.flatMap { URL(string: $0.baseUrl) }
                    )
                }
                return "/api/v1/resources/\(resource.id)/blob"
            }()
            // TipTap is JSON-driven: must insert via JS (markdown-only never re-renders).
            // Seed blob cache + hydrate so file:// WebView can paint the protected src.
            let inserted = await SharedTipTapRuntime.editor.insertImage(
                src: imageSrc,
                alt: prepared.filename,
                displayData: prepared.data,
                mimeType: prepared.mimeType
            )
            if !inserted {
                throw APIError(
                    status: 0,
                    code: nil,
                    message: env.preferences.t(
                        "Upload succeeded but insert into editor failed. Please try again.",
                        zh: "图片已上传，但插入编辑器失败，请重试。",
                        pl: "Przesłano obraz, ale nie udało się wstawić go do edytora. Spróbuj ponownie."
                    )
                )
            }
            onInserted?(imageSrc)
            if !isImportingImageBatch {
                _ = await SharedTipTapRuntime.editor.groupImages(sources: [imageSrc])
            }
            // Snapshot TipTap JSON (order is authoritative). Only inject if the resource
            // is truly missing — never append a second image node at document end.
            await pullEditorSnapshotIfPossible()
            if !EditorContentCodec.jsonContainsResource(contentJSON, src: imageSrc) {
                viewModel.ensureImageInContent(imageSrc: imageSrc, alt: prepared.filename)
            } else {
                viewModel.reconcileMarkdownWithJSON()
            }
            editGeneration &+= 1
            isDirty = true
            // Persist immediately so leaving the editor cannot orphan the resource.
            await drainPendingSave()
            NSLog(
                "MemoEditView insertImageData: done src=%@ mdHas=%d jsonHas=%d textLen=%d",
                imageSrc,
                contentMarkdown.contains(imageSrc) ? 1 : 0,
                EditorContentCodec.jsonContainsResource(contentJSON, src: imageSrc) ? 1 : 0,
                EditorContentCodec.plainText(markdown: contentMarkdown, json: contentJSON).count
            )
        }
        if !succeeded {
            showUploadError = true
            NSLog("MemoEditView insertImageData failed: %@", error ?? "unknown")
        }
        return succeeded
    }

    // MARK: - Voice memos

    /// Keep the recording on the device, insert its block, then try to upload it.
    private func handleVoiceMemoRecording(_ recording: VoiceMemoRecording) async {
        let entry = PendingVoiceMemo(
            clientId: recording.clientId,
            filename: recording.filename,
            mimeType: recording.mimeType,
            byteSize: recording.byteSize,
            durationMs: recording.durationMs,
            createdAt: Date()
        )
        PendingVoiceMemoStore.shared.add(entry)
        let inserted = await SharedTipTapRuntime.editor.insertVoiceMemo(attrs: [
            "clientId": entry.clientId,
            "filename": entry.filename,
            "mimeType": entry.mimeType,
            "byteSize": entry.byteSize,
            "durationMs": entry.durationMs,
        ])
        guard inserted else {
            // The file stays in Application Support; tell the user instead of dropping it.
            voiceMemoNotice = env.preferences.t(
                "The recording is saved on this device but could not be added to the note.",
                zh: "录音已保存在此设备上，但无法插入笔记。",
                ja: "録音はこの端末に保存されましたが、ノートに追加できませんでした。",
                pl: "Nagranie zapisano na tym urządzeniu, ale nie udało się dodać go do notatki."
            )
            return
        }
        let limit = env.preferences.voiceMemoMaxMinutes
        voiceMemoNotice = recording.reachedLimit
            ? env.preferences.t(
                "Recording stopped at the \(limit)-minute limit.",
                zh: "录音已在 \(limit) 分钟上限处停止。",
                ja: "\(limit) 分の上限で録音を停止しました。",
                pl: "Nagrywanie zatrzymano po osiągnięciu limitu \(limit) min."
            )
            : nil
        await pullEditorSnapshotIfPossible()
        editGeneration &+= 1
        isDirty = true
        await drainPendingSave()
        await uploadPendingVoiceMemo(clientId: entry.clientId)
    }

    /// Retry recordings whose blocks are in this note but not uploaded yet.
    private func uploadPendingVoiceMemos() async {
        for entry in PendingVoiceMemoStore.shared.entries(referencedBy: contentJSON) {
            await uploadPendingVoiceMemo(clientId: entry.clientId)
        }
    }

    /// Upload one pending recording and write its URL into the block. Failures keep the
    /// file and the pending block; the next open of this note (or return to the app) retries.
    private func uploadPendingVoiceMemo(clientId: String) async {
        let store = PendingVoiceMemoStore.shared
        guard !uploadingVoiceMemoIds.contains(clientId), var entry = store.entry(clientId: clientId) else { return }
        uploadingVoiceMemoIds.insert(clientId)
        defer { uploadingVoiceMemoIds.remove(clientId) }
        let gate = presenceGate
        let savedOffline = env.preferences.t(
            "The recording is saved on this device. It uploads when you open this note online.",
            zh: "录音已保存在此设备上，恢复联网后打开此笔记即可上传。",
            ja: "録音はこの端末に保存されました。オンラインでこのノートを開くとアップロードされます。",
            pl: "Nagranie zapisano na tym urządzeniu. Zostanie przesłane po otwarciu tej notatki online."
        )
        do {
            if entry.uploadedURL == nil {
                guard let fileURL = try? VoiceMemoFiles.fileURL(clientId: clientId),
                      FileManager.default.fileExists(atPath: fileURL.path)
                else {
                    NSLog("MemoEditView voice memo: file missing for %@", clientId)
                    return
                }
                guard let serverId = try await voiceMemoUploadMemoId() else {
                    if gate.isActive { voiceMemoNotice = savedOffline }
                    return
                }
                let resource = try await env.session.client.uploadMemoResource(
                    memoId: serverId,
                    filename: entry.filename,
                    mimeType: entry.mimeType,
                    fileURL: fileURL
                )
                let baseURL = env.session.session.flatMap { URL(string: $0.baseUrl) }
                let src = resource.url.contains("/api/v1/resources/")
                    ? ResourceCache.normalizeProtectedResourcePath(resource.url, baseURL: baseURL)
                    : "/api/v1/resources/\(resource.id)/blob"
                store.markUploaded(clientId: clientId, url: src, byteSize: resource.byteSize)
                // Play straight from the local copy, online or not.
                if let data = try? Data(contentsOf: fileURL) {
                    await SharedTipTapRuntime.editor.seedAudioResource(id: resource.id, data: data, mimeType: entry.mimeType)
                }
                entry = store.entry(clientId: clientId) ?? entry
            }
            // A closed editor must not write into whatever note the shared editor shows now.
            guard gate.isActive, let url = entry.uploadedURL else { return }
            let completed = await SharedTipTapRuntime.editor.completeVoiceMemo(clientId: clientId, attrs: [
                "url": url,
                "filename": entry.filename,
                "mimeType": entry.mimeType,
                "byteSize": entry.uploadedByteSize ?? entry.byteSize,
                "durationMs": entry.durationMs,
            ])
            guard completed else { return }
            store.remove(clientId: clientId)
            if voiceMemoNotice == savedOffline { voiceMemoNotice = nil }
            await pullEditorSnapshotIfPossible()
            editGeneration &+= 1
            isDirty = true
            await drainPendingSave()
        } catch {
            NSLog("MemoEditView voice memo upload failed: %@", String(describing: error))
            if gate.isActive { voiceMemoNotice = savedOffline }
        }
    }

    /// Server memo id for a voice memo upload, or nil while the note exists only on this device.
    /// A new note is stored first and then synced (throws offline, losing nothing).
    private func voiceMemoUploadMemoId() async throws -> String? {
        if let memoId, !memoId.hasPrefix("local:") { return memoId }
        guard let localId = memoId else { return try await materializeForImage() }
        guard let scope = env.session.dataScope else { return nil }
        await env.runSyncCycle()
        if let resolved = try? env.mirror.resolveMemo(scope: scope, id: localId), !resolved.id.hasPrefix("local:") {
            memoId = resolved.id
            expectedRevision = resolved.revision
            expectedContentHash = resolved.contentHash
            return resolved.id
        }
        return nil
    }

    private func importInitialSharedImagesIfNeeded() async {
        guard !didImportSharedImages, !initialSharedImages.isEmpty else { return }
        didImportSharedImages = true
        for image in initialSharedImages {
            do {
                let data = try Data(contentsOf: image.fileURL)
                let succeeded = await insertImageData(data, filename: image.filename)
                env.shareHandoff.removeImage(image)
                guard succeeded else { return }
            } catch {
                env.shareHandoff.removeImage(image)
                self.error = error.localizedDescription
                showUploadError = true
                return
            }
        }
    }

    /// When compression is off, still normalize HEIC → JPEG for reliable upload mime.
    private static func preparedUpload(
        from data: Data,
        preferredName: String
    ) -> (data: Data, mimeType: String, filename: String) {
        let normalized = ImagePickerData.normalize(data)
        let mime = TipTapResourceLoader.sniffImageMime(normalized)
        let resolvedMime = mime == "application/octet-stream" ? "image/jpeg" : mime
        let ext: String
        switch resolvedMime {
        case "image/png": ext = "png"
        case "image/gif": ext = "gif"
        case "image/webp": ext = "webp"
        case "image/svg+xml": ext = "svg"
        default: ext = "jpg"
        }
        let base = (preferredName as NSString).deletingPathExtension
        let name = base.isEmpty ? "image.\(ext)" : "\(base).\(ext)"
        return (normalized, resolvedMime, name)
    }
}

struct MemoTagPickerSheet: View {
    @Environment(AppEnvironment.self) private var env
    @Environment(\.dismiss) private var dismiss
    @State private var selection: [String]
    @State private var query = ""
    @State private var availableTags: [TagSummary] = []
    @State private var error: String?
    let allowCreate: Bool
    let maxSelections: Int
    let closeOnSelection: Bool
    /// Already localized sheet title; nil shows "Choose tags".
    let title: String?
    let onChange: ([String]) -> Void

    init(
        selectedTags: [String],
        allowCreate: Bool = true,
        maxSelections: Int = 24,
        closeOnSelection: Bool = false,
        title: String? = nil,
        onChange: @escaping ([String]) -> Void
    ) {
        _selection = State(initialValue: selectedTags)
        self.allowCreate = allowCreate
        self.maxSelections = maxSelections
        self.closeOnSelection = closeOnSelection
        self.title = title
        self.onChange = onChange
    }

    private var normalizedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^#", with: "", options: .regularExpression)
    }

    private var visibleTags: [TagSummary] {
        guard !normalizedQuery.isEmpty else { return availableTags }
        return availableTags.filter { $0.name.localizedCaseInsensitiveContains(normalizedQuery) }
    }

    private var hasExactMatch: Bool {
        availableTags.contains { $0.name.caseInsensitiveCompare(normalizedQuery) == .orderedSame }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                if !selection.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(selection, id: \.self) { tag in
                                Button {
                                    toggle(tag)
                                } label: {
                                    HStack(spacing: 4) {
                                        Text("#\(tag)")
                                        Image(systemName: "xmark")
                                    }
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(AppTheme.accent)
                                    .padding(.horizontal, 11)
                                    .frame(minHeight: 32)
                                    .background(AppTheme.accentSoft)
                                    .clipShape(Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(env.preferences.t("Remove tag \(tag)", zh: "移除标签 \(tag)", pl: "Usuń tag \(tag)"))
                            }
                        }
                        .padding(.horizontal, 16)
                    }
                }

                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(AppTheme.muted)
                    TextField(
                        allowCreate
                            ? env.preferences.t("Search or enter a new tag", zh: "搜索或输入新标签", pl: "Wyszukaj lub wpisz nowy tag")
                            : env.preferences.t("Search tags", zh: "搜索标签", pl: "Szukaj tagów"),
                        text: $query
                    )
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onSubmit {
                            if allowCreate { createTag() }
                        }
                    if allowCreate && !normalizedQuery.isEmpty && !hasExactMatch && selection.count < maxSelections {
                        Button(env.preferences.t("Create", zh: "新建", pl: "Utwórz"), action: createTag)
                            .font(.system(size: 13, weight: .bold))
                    }
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 42)
                .background(AppTheme.card)
                .clipShape(RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).stroke(AppTheme.border, lineWidth: 1))
                .padding(.horizontal, 16)

                if let error {
                    Text(error).font(.system(size: 13)).foregroundStyle(AppTheme.danger)
                }

                List(visibleTags, id: \.name) { tag in
                    Button {
                        toggle(tag.name)
                    } label: {
                        HStack {
                            Image(systemName: selection.contains(tag.name) ? "checkmark.square.fill" : "square")
                                .foregroundStyle(selection.contains(tag.name) ? AppTheme.accent : AppTheme.muted)
                            Text("#\(tag.name)").foregroundStyle(AppTheme.title)
                            Spacer()
                            Text(env.preferences.t("\(tag.memoCount) notes", zh: "\(tag.memoCount) 条笔记", pl: "Notatki: \(tag.memoCount)"))
                                .font(.system(size: 12))
                                .foregroundStyle(AppTheme.muted)
                        }
                    }
                    .buttonStyle(.plain)
                }
                .listStyle(.plain)
                .overlay {
                    if visibleTags.isEmpty {
                        ContentUnavailableView(
                            env.preferences.t("No matching tags", zh: "暂无匹配标签", pl: "Brak pasujących tagów"),
                            systemImage: "tag",
                            description: allowCreate
                                ? Text(env.preferences.t("Enter a name to create a new tag.", zh: "可以输入名称创建新标签。", pl: "Wpisz nazwę, aby utworzyć nowy tag."))
                                : Text(env.preferences.t("Try another keyword.", zh: "换个关键词再试。", pl: "Spróbuj innego słowa kluczowego."))
                        )
                    }
                }
            }
            .padding(.top, 12)
            .navigationTitle(title ?? env.preferences.t("Choose tags", zh: "选择标签", pl: "Wybierz tagi"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(env.preferences.t("Done", zh: "完成", pl: "Gotowe")) { dismiss() }
                }
            }
            .task { loadTags() }
        }
    }

    private func loadTags() {
        guard let scope = env.session.dataScope else { return }
        do {
            availableTags = try env.mirror.listTags(scope: scope)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func toggle(_ tag: String) {
        selection = MobileUI.toggleTagSelection(current: selection, tag: tag, maxSelections: maxSelections)
        onChange(selection)
        if closeOnSelection {
            dismiss()
        }
    }

    private func createTag() {
        let additions = normalizedQuery
            .split(whereSeparator: { $0 == "," || $0 == "，" || $0.isNewline })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        for tag in additions where selection.count < maxSelections && !selection.contains(tag) {
            selection.append(tag)
        }
        query = ""
        onChange(selection)
    }

}


// MARK: - Compact notebook picker for create/edit

struct EditNotebookPickerSheet: View {
    @Environment(AppEnvironment.self) private var env
    @Environment(\.dismiss) private var dismiss
    let notebooks: [Notebook]
    let selectedId: String
    var onSelect: (String) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(env.preferences.t("Choose notebook", zh: "选择笔记本", pl: "Wybierz notatnik"))
                    .font(.system(size: 16, weight: .bold))
                    .foregroundStyle(AppTheme.title)
                Spacer()
                Button(env.preferences.t("Close", zh: "关闭", pl: "Zamknij")) { dismiss() }
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(AppTheme.slate)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(AppTheme.card)
            .overlay(alignment: .bottom) {
                Rectangle().fill(AppTheme.border).frame(height: 1)
            }

            List {
                ForEach(notebooks, id: \.id) { nb in
                    Button {
                        onSelect(nb.id)
                        dismiss()
                    } label: {
                        HStack {
                            Text(nb.name)
                                .foregroundStyle(AppTheme.title)
                            Spacer()
                            if nb.id == selectedId {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(AppTheme.accent)
                            }
                        }
                    }
                }
            }
            .listStyle(.plain)
        }
        .background(AppTheme.card)
    }
}
