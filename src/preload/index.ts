import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import { hasDebugRendererArg } from '@shared/debug'

const INVOKE_CHANNELS = [
  // FTP
  'ftp:connect',
  'ftp:disconnect',
  'ftp:list',
  'ftp:getStatus',
  'ftp:getLastServer',
  'ftp:getRecentServers',
  'ftp:deleteServer',
  'ftp:saveServer',
  'ftp:getPasswordProtection',
  'ftp:getRecentPaths',
  'ftp:downloadPreview',
  'ftp:deleteBatch',
  'ftp:rename',
  'ftp:mkdir',
  // Local FS
  'local:list',
  'local:getHome',
  'local:selectDirectory',
  'local:selectSaveDirectory',
  'local:expandForUpload',
  'local:copyFiles',
  'local:deleteBatch',
  'local:rename',
  'local:mkdir',
  'local:getPlaces',
  'local:stat',
  'local:preview',
  // App
  'app:setTheme',
  // Transfer
  'transfer:enqueue',
  'transfer:enqueueBatch',
  'transfer:cancel',
  'transfer:clearCompleted',
  'transfer:getAll',
  'transfer:send',
  'transfer:retry',
  // File operations (copy/move/delete progress)
  'operation:cancel',
  'operation:clearFinished',
  'operation:getAll',
  // Thumbnail
  'thumbnail:request',
  'thumbnail:requestBatch',
  'thumbnail:cancelAll',
  // Cache
  'cache:getStats',
  'cache:clear',
  // Drag
  'drag:start',
  // Gallery / local thumbnails
  'gallery:remoteFolderPreview',
  'gallery:localFolderPreview',
  'gallery:cancelAll',
  'localThumbnail:request',
  'localThumbnail:clear',
  // Application updates
  'update:getState',
  'update:check',
  'update:download',
  'update:setAutoUpdate',
  'update:install',
  // Built-in MCP server
  'mcp:getState',
  'mcp:setEnabled',
  'mcp:regenerateToken',
  'agent:stop',
  'agent:getActivity',
  // Built-in agent (builtin-agent B20)
  'agent:status',
  'agent:login',
  'agent:login-cancel',
  'agent:logout',
  'agent:start',
  'agent:send',
  'agent:steer',
  'agent:set-option',
  'agent:cancel',
  'agent:end',
  'agent:state',
  'agent:approval-respond',
  'agent:approval-pending',
  'agent:grants',
  'agent:revoke-grant',
  'agent:policy',
  'agent:set-preset',
  'agent:set-override',
  'agent:allowed-folders',
  'agent:set-allowed-folders',
  'agent:ui-context'
] as const

const EVENT_CHANNELS = [
  'ftp:connectionStatus',
  'transfer:updated',
  'operation:updated',
  'operation:progress',
  'thumbnail:ready',
  'thumbnail:error',
  'localThumbnail:ready',
  'localThumbnail:error',
  'update:stateChanged',
  // Agent access: the GUI follows what agents change
  'ftp:remoteChanged',
  'agent:session',
  'agent:activity',
  'agent:runner-event',
  'agent:login-output',
  'agent:approval'
] as const

type InvokeChannel = (typeof INVOKE_CHANNELS)[number]
type EventChannel = (typeof EVENT_CHANNELS)[number]

const invokeSet = new Set<string>(INVOKE_CHANNELS)
const eventSet = new Set<string>(EVENT_CHANNELS)

const api = {
  invoke: <T>(channel: InvokeChannel, ...args: unknown[]): Promise<T> => {
    if (!invokeSet.has(channel)) {
      return Promise.reject(new Error(`IPC channel not allowed: ${channel}`))
    }
    return ipcRenderer.invoke(channel, ...args) as Promise<T>
  },
  on: (channel: EventChannel, callback: (...args: unknown[]) => void): (() => void) => {
    if (!eventSet.has(channel)) {
      throw new Error(`IPC event channel not allowed: ${channel}`)
    }
    const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]): void => {
      callback(...args)
    }
    ipcRenderer.on(channel, handler)
    return () => {
      ipcRenderer.removeListener(channel, handler)
    }
  },
  // Electron 32+ removed File.path; resolve absolute path via webUtils.
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  // Set by the main process through webPreferences.additionalArguments so views
  // can offer developer affordances (Shift+right-click) only while debugging.
  debugToolsEnabled: hasDebugRendererArg(process.argv),
  // The renderer needs the platform to pick modifier rules (Ctrl+click is the
  // secondary click on macOS). `navigator.platform` is deprecated, so pass the
  // process value across the bridge the same way as `debugToolsEnabled`.
  platform: process.platform
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
