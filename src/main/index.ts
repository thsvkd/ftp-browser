import { app, shell, BrowserWindow, safeStorage } from 'electron'
import { join } from 'path'
import icon from '../../resources/icon.png?asset'
import { initDatabase } from './db/database'
import { createPasswordVault } from './db/passwordVault'
import { registerFtpHandlers } from './ipc/ftpHandlers'
import { registerLocalFsHandlers } from './ipc/localFsHandlers'
import { registerOperationHandlers } from './ipc/operationHandlers'
import { registerTransferHandlers } from './ipc/transferHandlers'
import { registerThumbnailHandlers, thumbnailEvents } from './ipc/thumbnailHandlers'
import { registerPreviewHandlers } from './ipc/previewHandlers'
import { registerDragHandlers } from './ipc/dragHandlers'
import { registerGalleryHandlers } from './ipc/galleryHandlers'
import { registerUpdateHandlers } from './ipc/updateHandlers'
import { registerAppHandlers } from './ipc/appHandlers'
import {
  buildCliCommand,
  bundledCliPath,
  registerAgentHandlers,
  registerMcpHandlers
} from './ipc/mcpHandlers'
import { McpService } from './mcp/McpService'
import { createAgentService } from './agent/agentService'
import { registerAgentChatHandlers } from './ipc/agentChatHandlers'
import { createMcpToolServer, type McpToolDeps } from './mcp/mcpTools'
import { createApprovalGate, dbSettings } from './mcp/approvalGate'
import { createUiContextStore } from './mcp/uiContext'
import { isWebUrl } from './utils/webUrl'
import { createJobTracker } from './mcp/jobTracker'
import { createAgentActivity } from './mcp/agentActivity'
import { createThumbnailPreviewer } from './mcp/thumbnailPreviews'
import { ConnectionRegistry, createSession } from './ftp/ConnectionRegistry'
import { RemoteFolderPreviewCache } from './ftp/RemoteFolderPreviewCache'
import { TransferHub } from './transfer/TransferHub'
import { CacheManager } from './thumbnail/CacheManager'
import { ThumbnailGenerator } from './thumbnail/ThumbnailGenerator'
import { registerDevtools } from './debug/devtools'
import { applyApplicationMenu } from './menu/appMenu'
import { hideOnCloseOnMac } from './windowLifecycle'
import { UpdateManager, isAutomaticUpdateSupported } from './update/UpdateManager'
import { autoUpdater } from 'electron-updater'
import {
  PACKAGED_SMOKE_USER_DATA_ENV,
  isPackagedSmokeTest,
  startPackagedSmokeTest
} from './smokeTest'
import { isDebugEnabled, debugRendererArgs, DEVTOOLS_FLAG } from '@shared/debug'
import { APP_NAME } from '@shared/constants'

const isDev = !app.isPackaged
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const debugEnabled = isDebugEnabled(process.argv)
const smokeTestEnabled = isPackagedSmokeTest(process.argv, app.isPackaged)
const smokeUserDataPath = process.env[PACKAGED_SMOKE_USER_DATA_ENV]

if (smokeTestEnabled && smokeUserDataPath) {
  app.setPath('userData', smokeUserDataPath)
}

let mainWindow: BrowserWindow | null = null
let isQuitting = false
app.on('before-quit', () => {
  isQuitting = true
})

function createWindow(): BrowserWindow {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 1024,
    minHeight: 600,
    show: false,
    autoHideMenuBar: false,
    title: APP_NAME,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      additionalArguments: debugRendererArgs(debugEnabled)
    }
  })

  mainWindow.on('ready-to-show', () => {
    if (!smokeTestEnabled) mainWindow?.show()
  })
  hideOnCloseOnMac(mainWindow, process.platform, () => isQuitting)

  if (smokeTestEnabled) {
    startPackagedSmokeTest(mainWindow.webContents, {
      exit: (code) => app.exit(code),
      log: (message) => console.log(message),
      error: (message) => console.error(message),
      setTimeout: (handler, timeoutMs) => setTimeout(handler, timeoutMs),
      clearTimeout: (handle) => clearTimeout(handle)
    })
  }

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isWebUrl(details.url)) shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (isDev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return mainWindow
}

app.whenReady().then(() => {
  if (smokeTestEnabled && !smokeUserDataPath) {
    console.error(`[smoke] ${PACKAGED_SMOKE_USER_DATA_ENV} is required`)
    app.exit(1)
    return
  }

  if (process.platform === 'win32') {
    app.setAppUserModelId(isDev ? process.execPath : 'com.ftp-browser')
  }

  if (debugEnabled) {
    // Mirrors matchDebugShortcut: macOS adds the Cmd+Option pair and still
    // accepts the Windows chords, so both are worth announcing there (D8).
    const macOnlyChords = process.platform === 'darwin' ? 'Cmd+Option+I, Cmd+Option+C, ' : ''
    console.log(
      `[debug] Developer tools enabled (${DEVTOOLS_FLAG}): ` +
        `${macOnlyChords}F12, Ctrl+Shift+C, Shift+right-click`
    )
  }

  app.on('browser-window-created', (_, window) => {
    registerDevtools(window, debugEnabled, process.platform)
  })

  applyApplicationMenu(process.platform)
  const win = createWindow()
  const db = initDatabase()
  // 저장된 비밀번호는 safeStorage 비동기 API로 암호화한다(앱 ready 뒤에만 쓸 수 있다).
  // 예전 평문 행은 백그라운드에서 옮기고, 실패한 행은 평문 그대로 남는다(E4·E5).
  const passwords = createPasswordVault(db, safeStorage)
  void passwords.migrate().then(
    ({ migrated, failed }) => {
      if (migrated > 0 || failed > 0) {
        console.log(`[passwords] Encrypted ${migrated} saved password(s), ${failed} failed`)
      }
    },
    (err) => console.error('[passwords] Saved-password migration failed:', err)
  )

  // 연결마다 세션(매니저·파일 작업·전송 큐·풀·썸네일·폴더 미리보기 큐)이 하나다. 세션 팩토리가 쓰는
  // 캐시·생성기는 앱에 하나라 레지스트리보다 먼저 만든다(multi-connection §8-4).
  const cacheManager = new CacheManager(db)
  const generator = new ThumbnailGenerator()
  const folderCache = new RemoteFolderPreviewCache(db)
  const shared = { cacheManager, generator, folderCache, ...thumbnailEvents(win) }
  const registry = new ConnectionRegistry((key) => createSession(key, shared))
  const hub = new TransferHub(registry)

  // Register IPC handlers
  const operationManager = registerOperationHandlers(win)
  registerFtpHandlers(win, operationManager, passwords, registry)
  const localFs = registerLocalFsHandlers(win, operationManager)
  registerTransferHandlers(win, registry, hub, localFs)
  registerThumbnailHandlers(registry, cacheManager)
  registerPreviewHandlers(db, registry)
  registerDragHandlers(registry)
  registerGalleryHandlers(win, registry, folderCache)
  registerAppHandlers()

  // 에이전트(내장 MCP 서버, ftpb)는 GUI와 같은 연결·전송 큐·파일 작업·썸네일 캐시를 쓴다(기본 꺼짐).
  // 도구마다 대상 연결을 고른다(server 인자, 마지막 사용 연결, 유일한 연결 — multi-connection MC18).
  const broadcast = (channel: string, payload: unknown): void => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.webContents.isDestroyed()) w.webContents.send(channel, payload)
    }
  }
  const activity = createAgentActivity(
    (event) => broadcast('agent:activity', event),
    hub,
    operationManager
  )
  const agentDeps: McpToolDeps = {
    version: app.getVersion(),
    db,
    connections: registry,
    transfers: hub,
    target: {},
    operations: operationManager,
    localFs,
    passwords,
    previews: createThumbnailPreviewer(registry, generator, cacheManager),
    jobs: createJobTracker(hub, operationManager),
    activity,
    // 접속 토큰이 든 앱 데이터 폴더는 에이전트가 읽지 못한다
    protectedPaths: [app.getPath('userData')],
    // 내장 에이전트가 바꿔도 되는 폴더: 고정 폴더 여섯과 사용자가 더한 폴더(`agentChat.allowedRoots`)
    allowedRoots: () => agentChat.allowedRoots(),
    onSession: (event) => {
      if (!win.isDestroyed()) win.webContents.send('agent:session', event)
    }
  }
  // 내장 에이전트(단계 3)의 호출은 확인 게이트를 거치고, 외부 에이전트 호출은 지금처럼 그대로 실행한다(B13).
  const approvalGate = createApprovalGate(dbSettings(db))
  const uiContext = createUiContextStore((dir) => localFs.wasListed(dir))
  registry.on('connectionStatus', (state: { server: string; status: string }) => {
    if (state.status !== 'connected') approvalGate.dropServer(state.server)
  })
  const mcp = new McpService(
    db,
    (audience) =>
      createMcpToolServer(
        audience === 'builtin'
          ? { ...agentDeps, audience, gate: approvalGate, uiContext }
          : agentDeps
      ),
    undefined,
    { userDataDir: app.getPath('userData'), version: app.getVersion() }
  )
  registerMcpHandlers(
    mcp,
    buildCliCommand(process.platform, process.execPath, bundledCliPath(__dirname))
  )
  registerAgentHandlers(activity)
  void mcp.init()
  // 내장 에이전트 구동기(단계 3)와 그 IPC(단계 4a). 한 번에 하나의 대화만 연다.
  const agentService = createAgentService({
    userDataDir: app.getPath('userData'),
    acquireMcp: () => mcp.acquireBuiltin(),
    activity,
    gate: approvalGate,
    onEvent: (provider, event) => agentChat.onEvent(provider, event)
  })
  const agentChat = registerAgentChatHandlers({
    service: agentService,
    gate: approvalGate,
    uiContext,
    settings: dbSettings(db),
    defaultFolders: () =>
      (['documents', 'downloads', 'desktop', 'pictures', 'videos', 'music'] as const).flatMap(
        (name) => {
          try {
            return [app.getPath(name)]
          } catch {
            return []
          }
        }
      ),
    protectedPaths: [app.getPath('userData')],
    broadcast
  })
  // 창을 닫으면(macOS에서 숨길 때도) 대화와 승인 카드를 끝낸다. 새로 고침은 대화를 두고 렌더러가
  // `agent:state`와 `agent:approval-pending`으로 다시 그린다.
  win.on('close', agentChat.end)
  app.on('will-quit', () => {
    agentChat.dispose()
    agentService.dispose()
    void mcp.stop()
  })

  const automaticUpdateSupported = isAutomaticUpdateSupported({
    isPackaged: app.isPackaged,
    platform: process.platform,
    isPortable: process.env.PORTABLE_EXECUTABLE_FILE !== undefined,
    isSmokeTest: smokeTestEnabled
  })
  const autoUpdateRow = db.prepare("SELECT value FROM settings WHERE key = 'autoUpdate'").get() as
    | { value: string }
    | undefined
  const updateManager = new UpdateManager(
    app.getVersion(),
    automaticUpdateSupported ? autoUpdater : null,
    (state) => {
      if (!win.isDestroyed()) win.webContents.send('update:stateChanged', state)
    },
    autoUpdateRow?.value !== '0'
  )
  registerUpdateHandlers(updateManager, (enabled) => {
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('autoUpdate', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(enabled ? '1' : '0')
  })
  if (automaticUpdateSupported) {
    win.webContents.once('did-finish-load', () => {
      void updateManager.check()
    })
    app.on('before-quit', () => updateManager.beforeQuit())
    // 오래 켜 두는 앱이라 시작 시 한 번만 확인하면 며칠씩 뒤처질 수 있다.
    setInterval(() => void updateManager.check(), UPDATE_CHECK_INTERVAL_MS)
  }

  // 위의 IPC 처리기는 모두 `win` 하나에 묶여 있다. 새 창을 만들면 이벤트를 받지 못하므로 그 창을 다시 보인다.
  app.on('activate', () => {
    if (!win.isDestroyed()) win.show()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
