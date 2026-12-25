/**
 * PlayerService（§4.1 / §4.3）：主进程统一播放门面。
 * - 单飞：同时只允许一个活动会话；
 * - 探测 → 层路由 → 回环代理 / 重封装 / mpv；
 * - 会话终止彻底：kill 子进程 + AbortController + 注销代理会话；
 * - 状态机统一上报出口（ended 锁定、seek 吸附、自愈看门狗）。
 */
import { type BrowserWindow } from 'electron'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  MediaProbe,
  PlayerAudioTrack,
  PlayerEngineKind,
  PlayerNextItem,
  PlayerProgress,
  PlayerReport,
  PlayerSession,
  PlayerState,
  PlayerSubtitleTrack,
  PlayerTier,
  SubtitleReadResult
} from '@shared/player'
import { languageLabel, mimeOfContainer } from '@shared/player'
import type { FileEntry, StatResult } from '@shared/types'
import { mediaTypeOf, SEGMENT_SIZE } from '@shared/constants'
import type { TierPreference } from '@shared/settings'
import { sortEntries, sortPreferenceKey } from '@shared/sort'
import { settings } from '../settings/store'
import { database } from '../db/database'
import { readPlayerProgress, writePlayerProgress } from '../db/records/player'
import { connections } from '../services/connection-service'
import { covers } from '../services/cover-service'
import { directories } from '../services/directory-service'
import { images } from '../services/image-service'
import { getAppPaths } from '../app/paths'
import {
  normalizeVirtualPath,
  parentPath,
  fileNameOf,
  extensionOf,
  remapPath as remapVirtualPath
} from '../storage/path'
import { broadcast } from '../ipc/events'
import { logger } from '../utils/logger'
import { clearBinaryCache, hasBinary, missingBinaryMessage, resolveBinary } from './binaries'
import { chooseTier, canUseTierB, containerOf } from './engine-router'
import { probes as probeService } from './probe-service'
import { CachedRangeReader } from './cached-range-reader'
import { SegmentCache, cacheKeyOf } from './segment-cache'
import { mediaIndex } from '../cache/media-index'
import { LoopbackProxy, type ProxySession, type RemuxStream } from './loopback-proxy'
import { startRemux, type RemuxProcess } from './remux'
import { MpvBridge } from './mpv'
import { PlaybackStateMachine } from './playback-state'
import {
  decodeSubtitle,
  extractEmbeddedSubtitle,
  isSubtitleFile,
  matchExternalSubtitles,
  parseSubtitle,
  subtitleLanguageOf,
  assFontNames
} from './subtitles'
import { subtitleFonts } from './font-registry'
import {
  attachOverlayFollow,
  closePlayerOverlay,
  hidePlayerOverlay,
  showPlayerOverlay
} from '../window/player-overlay'

export interface OpenPlayerRequest {
  connId: string
  path: string
  startAt?: number
  audioTrack?: number
  audioOnly?: boolean
  /** 层升级 / 用户偏好覆盖 */
  forceTier?: PlayerTier
}

/** 需要跟随 mpv 覆盖层重定位的窗口事件（Electron 的 on/off 重载无法接受联合类型） */
type WindowFollowEvent = 'move' | 'resize' | 'enter-full-screen' | 'leave-full-screen'
const FOLLOW_EVENTS: readonly WindowFollowEvent[] = [
  'move',
  'resize',
  'enter-full-screen',
  'leave-full-screen'
]

interface FollowableWindow {
  on(event: WindowFollowEvent, listener: () => void): unknown
  off(event: WindowFollowEvent, listener: () => void): unknown
}

interface SessionContext {
  session: PlayerSession
  adapter: ReturnType<typeof connections.factory.get>
  proxySession: ProxySession
  reader: CachedRangeReader
  cache: SegmentCache
  /** 探测与字幕提取用的直连 URL（Tier B 也保留） */
  probeUrl: string
  modTime: number
  remuxes: Set<RemuxProcess>
  mpv: MpvBridge | null
  windowListeners: Array<{ event: WindowFollowEvent; listener: () => void }>
  detachOverlay: (() => void) | null
  window: BrowserWindow | null
}

const MB = 1024 * 1024

class PlayerService {
  readonly state = new PlaybackStateMachine()
  readonly proxy = new LoopbackProxy({
    logger,
    onError: (error) =>
      logger.warn(
        'player',
        `回环代理异常：${error instanceof Error ? error.message : String(error)}`
      )
  })
  private readonly probes = probeService
  private readonly subtitleCache = new Map<string, SubtitleReadResult>()
  private current: SessionContext | null = null
  private getWindow: () => BrowserWindow | null = () => null
  private ticker: NodeJS.Timeout | null = null
  private lastReportedTime = 0
  private lastPhase: PlayerState['phase'] = 'idle'

  bindWindow(getter: () => BrowserWindow | null): void {
    this.getWindow = getter
  }

  get session(): PlayerSession | null {
    return this.current?.session ?? null
  }

  private async createCache(): Promise<SegmentCache> {
    const limitBytes = Math.max(64, settings.get('cache.totalLimitMB')) * MB
    return new SegmentCache({
      root: join(getAppPaths().cacheDir, 'mediaSegments'),
      totalLimitBytes: limitBytes,
      enabled: settings.get('cache.contentCachingEnabled')
    })
  }

  private preferenceFor(force?: PlayerTier): TierPreference {
    if (force === 'A') return 'preferA'
    if (force === 'B') return 'preferB'
    if (force === 'C') return 'mpvOnly'
    return settings.get('player.tierPreference')
  }

  private audioMime(probe: MediaProbe, ext: string): string {
    if (probe.audio.length > 0) {
      const codec = probe.audio[0]?.codec ?? ''
      if (codec === 'flac') return 'audio/flac'
      if (codec === 'mp3') return 'audio/mpeg'
      if (codec === 'opus' || codec === 'vorbis') return 'audio/ogg'
      if (codec === 'wav') return 'audio/wav'
    }
    return mimeOfContainer(ext || containerOf(probe))
  }

  /**
   * 码率估算（bps）：容器级优先，其次音视频流之和，最后按文件大小 / 时长推算。
   * 全都未知时返回 0——秒数无法换算成字节偏移。
   */
  private bitrateOf(probe: MediaProbe, size: number): number {
    const streamBits = [...probe.video, ...probe.audio].reduce(
      (sum, stream) => sum + (stream.bitrate ?? 0),
      0
    )
    if (probe.bitrate && probe.bitrate > 0) return probe.bitrate
    if (streamBits > 0) return streamBits
    return probe.duration > 0 && size > 0 ? (size * 8) / probe.duration : 0
  }

  /**
   * `player.preloadSeconds` → 前向预读分片数（0 = 关闭预取）。
   * 码率未知时返回 null，沿用 reader 默认窗口。
   */
  private prefetchSegmentsOf(probe: MediaProbe, size: number): number | null {
    const seconds = settings.get('player.preloadSeconds')
    if (!(seconds > 0)) return 0
    const bitsPerSecond = this.bitrateOf(probe, size)
    if (!(bitsPerSecond > 0)) return null
    const bytes = (seconds * bitsPerSecond) / 8
    return Math.max(1, Math.min(32, Math.ceil(bytes / SEGMENT_SIZE)))
  }

  private buildAudioTracks(probe: MediaProbe): PlayerAudioTrack[] {
    return probe.audio.map((stream, index) => ({
      index,
      label: stream.title || `音轨 ${index + 1}`,
      codec: stream.codec,
      isDefault: stream.isDefault || index === 0,
      ...(stream.language ? { language: stream.language } : {}),
      ...(stream.channels ? { channels: stream.channels } : {})
    }))
  }

  private buildSubtitleTracks(
    probe: MediaProbe,
    entries: readonly FileEntry[],
    videoName: string
  ): PlayerSubtitleTrack[] {
    const tracks: PlayerSubtitleTrack[] = probe.subtitles.map((stream, index) => {
      const format =
        stream.codec === 'ass' || stream.codec === 'ssa'
          ? 'ass'
          : stream.codec === 'webvtt'
            ? 'vtt'
            : 'srt'
      return {
        id: `embedded:${stream.index}`,
        label: stream.title || `${languageLabel(stream.language) || '内嵌'}字幕 ${index + 1}`,
        kind: 'embedded',
        format,
        streamIndex: stream.index,
        isDefault: stream.isDefault,
        ...(stream.language ? { language: stream.language } : {})
      }
    })

    for (const entry of matchExternalSubtitles(entries, videoName)) {
      const ext =
        entry.ext === 'vtt'
          ? 'vtt'
          : entry.ext === 'ass'
            ? 'ass'
            : entry.ext === 'ssa'
              ? 'ssa'
              : 'srt'
      tracks.push({
        id: `external:${entry.path}`,
        label: entry.name,
        kind: 'external',
        format: ext,
        path: entry.path,
        isDefault: false,
        ...(subtitleLanguageOf(entry.name) ? { language: subtitleLanguageOf(entry.name) } : {})
      })
    }
    return tracks
  }

  private async listEntries(connId: string, dir: string): Promise<FileEntry[]> {
    try {
      // 走目录服务：过期缓存也立即返回、网络刷新转后台，起播不再为父目录 PROPFIND 等待
      const listing = await directories.list(connId, dir)
      return listing.entries
    } catch (error) {
      logger.debug(
        'player',
        `目录列举失败（不影响播放）：${error instanceof Error ? error.message : String(error)}`
      )
      return []
    }
  }

  private nextItemOf(
    connId: string,
    currentPath: string,
    mediaType: 'video' | 'audio',
    entries: readonly FileEntry[]
  ): PlayerNextItem | null {
    const siblings = entries.filter(
      (entry) => !entry.isDir && entry.path !== currentPath && entry.mediaType === mediaType
    )
    if (siblings.length === 0) return null
    const dir = parentPath(currentPath)
    const pref = settings.get('browse.sortPreferences.v1')[sortPreferenceKey(connId, dir)] ?? {
      key: 'name',
      ascending: true
    }
    const sorted = sortEntries(siblings, { key: pref.key, ascending: pref.ascending })
    const mode = settings.get('player.playMode')
    if (mode === 'singleLoop') return null
    if (mode === 'shuffle') {
      const pick = sorted[Math.floor(Math.random() * sorted.length)] as FileEntry
      return { connId, path: pick.path, name: pick.name }
    }
    // 当前文件不一定在同目录列表中（列表可能被过滤），按名称定位后继
    const position = sorted.findIndex((entry) => entry.path === currentPath)
    if (position >= 0) {
      const next = sorted[position + 1] ?? (sorted[0] as FileEntry)
      return { connId, path: next.path, name: next.name }
    }
    return { connId, path: sorted[0].path, name: sorted[0].name }
  }

  private async coverOf(
    connId: string,
    info: StatResult,
    entries: readonly FileEntry[]
  ): Promise<string | undefined> {
    const base = fileNameOf(info.path)
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
    const preferred = entries.find((entry) => {
      if (entry.isDir || entry.mediaType !== 'image') return false
      const stem = fileNameOf(entry.name)
        .replace(/\.[^.]+$/, '')
        .toLowerCase()
      return ['cover', 'folder', 'front', 'poster'].includes(stem)
    })
    const sameName = entries.find((entry) => {
      if (entry.isDir || entry.mediaType !== 'image') return false
      return (
        fileNameOf(entry.name)
          .replace(/\.[^.]+$/, '')
          .toLowerCase() === base
      )
    })
    const image = preferred ?? sameName
    if (image) {
      const cover = await covers.ensure(connId, image.path, image.size, image.modTime)
      if (cover) return cover.url
    }
    // 没有同目录封面图时退回媒体自身的内嵌封面（ID3 / FLAC / m4a），
    // 与全屏封面、mini 预览、系统媒体信息同源
    const embedded = await covers.ensure(connId, info.path, info.size, info.modTime, {
      embeddedAudio: true
    })
    return embedded?.url
  }

  async open(request: OpenPlayerRequest): Promise<PlayerSession> {
    await this.close()
    // 用户可能刚补/替换了二进制：每次打开重新探测（含 ffprobe），无需重启应用
    clearBinaryCache()
    const connId = request.connId
    const path = normalizeVirtualPath(request.path)
    const connection = connections.requireEnabled(connId)
    const adapter = connections.factory.get(connection)

    // 离线兜底（PC-605）：stat 失败时若媒体分片完整，直接用缓存元信息打开
    let info: StatResult
    let offline = false
    try {
      info = await adapter.stat(path)
    } catch (error) {
      const cached = mediaIndex.recall(connId, path)
      if (!cached || !mediaIndex.complete(cached)) {
        throw new Error('离线且未缓存：该媒体此前未完整缓存，需联网后再打开')
      }
      offline = true
      info = {
        name: cached.name,
        path,
        isDir: false,
        size: cached.size,
        modTime: cached.modTime,
        ext: cached.ext,
        mediaType: cached.mediaType,
        fingerprint: cached.fingerprint
      }
      logger.warn(
        'player',
        `离线打开已缓存媒体 ${path}：${error instanceof Error ? error.message : String(error)}`
      )
    }
    if (info.isDir) throw new Error('不能播放文件夹')
    const mediaType =
      info.mediaType === 'audio' ? 'audio' : info.mediaType === 'video' ? 'video' : null
    if (!mediaType) throw new Error('该文件不是视频或音频')
    if (!offline) {
      mediaIndex.remember({
        connId,
        path,
        name: info.name,
        size: info.size,
        modTime: info.modTime,
        fingerprint: info.fingerprint,
        ext: info.ext,
        mediaType,
        key: cacheKeyOf(connId, path, info.fingerprint)
      })
    }

    await this.proxy.ensureStarted()
    const cache = await this.createCache()
    const reader = new CachedRangeReader({
      adapter,
      connId,
      path,
      size: info.size,
      fingerprint: info.fingerprint,
      cache,
      onError: (error) =>
        logger.debug(
          'player',
          `预取失败：${error instanceof Error ? error.message : String(error)}`
        )
    })
    const proxySession: ProxySession = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      name: info.name,
      contentType: mediaType === 'audio' ? 'audio/mpeg' : 'video/mp4',
      size: info.size,
      reader
    }
    this.proxy.registerSession(proxySession)
    const probeUrl = this.proxy.streamUrl(proxySession)

    // 起播位置：显式请求 > 历史进度；已播完的媒体从头重播
    let startAt = 0
    if (request.startAt !== undefined) {
      startAt = Math.max(0, request.startAt)
    } else if (database.isOpen()) {
      const saved = readPlayerProgress(database.connection, connId, path)
      if (saved && !saved.finished) startAt = saved.currentTime
    }

    const probe = await this.probes.probe({
      connId,
      path,
      url: probeUrl,
      size: info.size,
      modTime: info.modTime,
      fingerprint: info.fingerprint,
      ext: info.ext
    })
    proxySession.contentType =
      mediaType === 'audio' ? this.audioMime(probe, info.ext) : mimeOfContainer(containerOf(probe))
    // 预读窗口按设置（秒）× 码率换算成分片数；未知码率沿用 reader 默认值
    const prefetchSegments = this.prefetchSegmentsOf(probe, info.size)
    if (prefetchSegments !== null) reader.setPrefetchCount(prefetchSegments)

    const caps = {
      ffmpeg: hasBinary('ffmpeg'),
      mpv: hasBinary('mpv'),
      transcodeAudio: settings.get('player.remuxAudioTranscode') === 'aac'
    }
    logger.info(
      'player',
      `解码层：ffmpeg=${caps.ffmpeg ? '有' : '无'} mpv=${caps.mpv ? '有' : '无'} 音频=${
        caps.transcodeAudio ? 'AAC' : '直通'
      }（${containerOf(probe)} / ${probe.source}）`
    )
    const decision = chooseTier(probe, this.preferenceFor(request.forceTier), caps)
    let tier = request.forceTier ?? decision.tier
    let warning = decision.warning
    if (request.forceTier && request.forceTier !== decision.tier) {
      tier = decision.tier
      warning = decision.warning ?? '所选解码层不可用，已自动降级'
    }
    if (!caps.ffmpeg && tier === 'B') {
      tier = 'C'
      warning = missingBinaryMessage('ffmpeg')
    }
    if (!caps.mpv && tier === 'C') {
      // 缺 mpv 时优先给可执行的补法，而不是上一层的降级说明
      throw new Error(missingBinaryMessage('mpv'))
    }

    const entries = offline ? [] : await this.listEntries(connId, parentPath(path))
    const audioTracks = this.buildAudioTracks(probe)
    const audioTrack = Math.min(
      Math.max(0, request.audioTrack ?? 0),
      Math.max(0, audioTracks.length - 1)
    )
    // Tier A 无法切轨：请求非默认音轨时自动升级 Tier B（保持 currentTime）
    if (tier === 'A' && audioTrack > 0 && caps.ffmpeg) {
      tier = 'B'
      warning = 'Chromium 不支持多音轨，已升级到重封装播放（Tier B）'
    }

    const baseName = info.name.replace(/\.[^.]+$/, '')
    const [author, ...titleParts] = baseName.split(' - ')
    const title = titleParts.length > 0 ? titleParts.join(' - ') : baseName
    const subtitleTracks = this.buildSubtitleTracks(probe, entries, info.name)
    const next = this.nextItemOf(connId, path, mediaType, entries)

    const engine: PlayerEngineKind = tier === 'A' ? 'html5' : tier === 'B' ? 'remux' : 'mpv'

    const session: PlayerSession = {
      id: proxySession.id,
      connId,
      path,
      name: info.name,
      mediaType,
      tier,
      engine,
      sourceUrl: tier === 'A' ? probeUrl : tier === 'C' ? probeUrl : null,
      remuxUrl: null,
      mime: proxySession.contentType,
      duration: probe.duration,
      size: info.size,
      fingerprint: info.fingerprint,
      startAt,
      title,
      ...(titleParts.length > 0 && author ? { author } : {}),
      probe,
      audioTracks,
      subtitleTracks,
      audioTrack,
      audioOnly: request.audioOnly === true || mediaType === 'audio',
      ...(warning ? { warning } : {}),
      next
    }

    const context: SessionContext = {
      session,
      adapter,
      proxySession,
      reader,
      cache,
      probeUrl,
      modTime: info.modTime,
      remuxes: new Set(),
      mpv: null,
      windowListeners: [],
      detachOverlay: null,
      window: null
    }

    if (tier === 'B') {
      session.remuxUrl = this.remuxUrlOf(context, startAt, audioTrack)
      this.proxy.registerRemux(session.id, (options) =>
        this.startRemuxFor(context, options.start, options.audioIndex, options.signal)
      )
    } else {
      this.proxy.registerRemux(session.id, null)
    }

    this.current = context
    // 起播点（含历史进度）的分片先铺路：A/B/C 共用同一条读流，字节定向预取对谁都有效
    const bitsPerSecond = this.bitrateOf(probe, info.size)
    if (bitsPerSecond > 0 || startAt === 0) {
      reader.warmup(bitsPerSecond > 0 ? Math.floor((startAt * bitsPerSecond) / 8) : 0)
    }
    if (tier === 'C') {
      try {
        await this.startMpv(context)
      } catch (error) {
        logger.warn(
          'player',
          `mpv 启动失败：${error instanceof Error ? error.message : String(error)}`
        )
        throw new Error(
          `兼容层启动失败：${error instanceof Error ? error.message : String(error)}；可先下载到本地后用系统播放器打开`
        )
      }
    }

    this.lastReportedTime = 0
    this.lastPhase = 'idle'
    this.state.start(session.id, tier, engine)
    this.state.setReadyInfo(probe.duration)
    this.state.setWarning(warning)
    this.startTicker()
    broadcast('evt:player-session', session)
    broadcast('evt:player-state', this.state.snapshot())
    logger.info(
      'player',
      `开始播放 ${info.name}（tier=${tier}, ${probe.source}, ${Math.round(info.size / MB)}MB）`
    )
    // 封面移出关键路径：会话已可起播，封面拿到后再补推一次会话（同一 id，渲染层只换数据）
    if (mediaType === 'audio' && !offline) {
      void this.coverOf(connId, info, entries)
        .then((coverUrl) => {
          if (!coverUrl || this.current !== context) return
          context.session.coverUrl = coverUrl
          broadcast('evt:player-session', context.session)
        })
        .catch((error: unknown) =>
          logger.debug(
            'player',
            `封面补取失败：${error instanceof Error ? error.message : String(error)}`
          )
        )
    }
    return session
  }

  private remuxUrlOf(context: SessionContext, start: number, audioIndex: number): string {
    return this.proxy.remuxUrl(
      context.session.id,
      context.session.name,
      Math.max(0, start),
      audioIndex
    )
  }

  private async startRemuxFor(
    context: SessionContext,
    start: number,
    audioIndex: number,
    signal: AbortSignal
  ): Promise<RemuxStream> {
    const ffmpeg = hasBinary('ffmpeg')
    if (!ffmpeg) throw new Error(missingBinaryMessage('ffmpeg'))
    const processHandle = startRemux({
      ffmpegPath: resolveBinary('ffmpeg') as string,
      sourceUrl: context.probeUrl,
      audioIndex,
      hasAudio: context.session.audioTracks.length > 0,
      transcodeAudio: settings.get('player.remuxAudioTranscode') === 'aac',
      audioOnly: context.session.audioOnly,
      start,
      signal
    })
    context.remuxes.add(processHandle)
    void processHandle.exited.then(({ code, stderrTail }) => {
      context.remuxes.delete(processHandle)
      if (signal.aborted || code === 0) return
      const detail = stderrTail.slice(-6).join('\n')
      logger.warn('player', `ffmpeg 退出异常（code=${code}）：${detail}`)
      if (this.current === context) {
        this.state.setError('重封装播放失败', detail)
        broadcast('evt:player-state', this.state.snapshot())
      }
    })
    return {
      stream: processHandle.stream,
      kill: processHandle.kill,
      contentType: 'video/mp4'
    }
  }

  private async startMpv(context: SessionContext): Promise<void> {
    const mpvPath = resolveBinary('mpv')
    if (!mpvPath) throw new Error(missingBinaryMessage('mpv'))
    const window = this.getWindow()
    const bounds = window ? window.getContentBounds() : { width: 1280, height: 720 }
    const bridge = new MpvBridge({
      mpvPath,
      sourceUrl: context.probeUrl,
      start: context.session.startAt,
      audioOnly: context.session.audioOnly,
      bounds,
      volume: 1,
      onTime: (seconds, duration) => {
        if (this.current !== context) return
        const before = this.state.snapshot()
        this.state.report('time', { currentTime: seconds, duration })
        // mpv 没有渲染层 'playing' 事件：时间确实推进时主动脱离 starting/buffering，
        // 否则控制层一直停在菊花、进度条不更新
        if (
          seconds > 0 &&
          before.seekTarget === null &&
          (before.phase === 'starting' || before.phase === 'buffering')
        ) {
          this.state.report('playing', { currentTime: seconds, duration })
        }
        broadcast('evt:player-state', this.state.snapshot())
      },
      onExit: (code) => {
        if (this.current !== context) return
        if (code === 0) {
          this.state.report('ended')
        } else {
          this.state.setError('mpv 已退出', `exit code ${code}`)
        }
        broadcast('evt:player-state', this.state.snapshot())
      }
    })
    await bridge.start()
    context.mpv = bridge
    context.window = window
    // 透明控制窗：mpv 原生窗口会盖住主窗口 DOM，控制层改由独立窗口承载
    showPlayerOverlay(window)
    context.detachOverlay = window ? attachOverlayFollow(window) : null
    if (window) {
      const follow = (): void => {
        if (this.current !== context || !context.mpv) return
        context.mpv.setBounds(window.getContentBounds())
      }
      const followable = window as unknown as FollowableWindow
      for (const event of FOLLOW_EVENTS) {
        followable.on(event, follow)
        context.windowListeners.push({ event, listener: follow })
      }
    }
  }

  private startTicker(): void {
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = setInterval(() => {
      if (!this.current) return
      const state = this.state.snapshot()
      const result = this.state.tick(Date.now(), state.currentTime)
      if (result.actions.length > 0 || result.state.phase !== this.lastPhase) {
        if (result.warning) logger.warn('player', result.warning)
        this.lastPhase = result.state.phase
        broadcast('evt:player-state', result.state)
      }
    }, 1000)
    this.ticker.unref?.()
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = null
  }

  async close(): Promise<void> {
    const context = this.current
    this.current = null
    this.stopTicker()
    this.lastReportedTime = 0
    if (!context) {
      broadcast('evt:player-session', null)
      return
    }
    context.reader.cancel()
    this.proxy.unregisterSession(context.proxySession.id)
    for (const remux of context.remuxes) remux.kill()
    context.remuxes.clear()
    context.mpv?.kill()
    context.mpv = null
    context.detachOverlay?.()
    context.detachOverlay = null
    hidePlayerOverlay()
    if (context.window) {
      const followable = context.window as unknown as FollowableWindow
      for (const { event, listener } of context.windowListeners) {
        followable.off(event, listener)
      }
    }
    context.windowListeners = []
    context.window = null
    this.state.report('pause')
    logger.info('player', `会话已终止：${context.session.name}`)
    broadcast('evt:player-session', null)
    broadcast('evt:player-state', {
      sessionId: null,
      phase: 'idle',
      engine: null,
      tier: null,
      currentTime: 0,
      duration: 0,
      bufferedEnd: 0,
      rate: 1,
      seekTarget: null,
      ended: false
    })
  }

  report(report: PlayerReport): void {
    const context = this.current
    if (!context || report.sessionId !== context.session.id) return
    if (report.engine && context.session.engine !== report.engine) return
    if (report.currentTime !== undefined) this.lastReportedTime = report.currentTime
    // 渲染层用元数据回填时长（探测降级场景）：同步会话时长，后续保存/切轨/降级都拿到真实总长
    if (
      report.duration !== undefined &&
      report.duration > 0 &&
      !(context.session.duration > 0)
    ) {
      context.session.duration = report.duration
      broadcast('evt:player-session', context.session)
    }
    const next = this.state.report(report.kind, report)
    if (report.kind === 'error' && report.message) {
      this.state.setError(report.message)
    }
    broadcast('evt:player-state', next)
  }

  /** 渲染层 seek 后取新的 Tier B 流地址；Tier A 直接由 `<video>` + Range 处理 */
  seek(time: number): { tier: PlayerTier; remuxUrl?: string } {
    const context = this.current
    if (!context) throw new Error('当前没有播放会话')
    const target = Math.max(0, time)
    this.state.report('seeking', { currentTime: target })
    broadcast('evt:player-state', this.state.snapshot())
    if (context.session.engine === 'mpv') {
      context.mpv?.seek(target)
      return { tier: 'C' }
    }
    if (context.session.engine === 'remux') {
      const remuxUrl = this.remuxUrlOf(context, target, context.session.audioTrack)
      return { tier: 'B', remuxUrl }
    }
    return { tier: 'A' }
  }

  async setAudioTrack(index: number): Promise<PlayerSession> {
    const context = this.current
    if (!context) throw new Error('当前没有播放会话')
    const clamped = Math.min(
      Math.max(0, index),
      Math.max(0, context.session.audioTracks.length - 1)
    )
    if (context.session.engine === 'mpv') {
      context.mpv?.setAudioTrack(clamped + 1)
      context.session.audioTrack = clamped
      broadcast('evt:player-session', context.session)
      return context.session
    }
    const resumeAt = this.lastReportedTime || context.session.startAt
    return this.open({
      connId: context.session.connId,
      path: context.session.path,
      startAt: resumeAt,
      audioTrack: clamped,
      audioOnly: context.session.audioOnly,
      forceTier: 'B'
    })
  }

  async setAudioOnly(audioOnly: boolean): Promise<PlayerSession> {
    const context = this.current
    if (!context) throw new Error('当前没有播放会话')
    if (context.session.audioOnly === audioOnly) return context.session
    const resumeAt = this.lastReportedTime || context.session.startAt
    return this.open({
      connId: context.session.connId,
      path: context.session.path,
      startAt: resumeAt,
      audioTrack: context.session.audioTrack,
      audioOnly,
      forceTier: context.session.tier
    })
  }

  /** Tier C 由 mpv 自持音量 / 倍速；A/B 层由渲染层 `<video>` 直接控制 */
  setVolume(volume: number): void {
    const context = this.current
    if (!context || context.session.engine !== 'mpv') return
    context.mpv?.setVolume(Math.max(0, Math.min(1, volume)))
  }

  setSpeed(rate: number): void {
    const context = this.current
    if (!context || context.session.engine !== 'mpv') return
    context.mpv?.setSpeed(Math.max(0.25, Math.min(4, rate)))
  }

  setPaused(paused: boolean): void {
    const context = this.current
    if (!context || context.session.engine !== 'mpv') return
    if (!paused && this.state.snapshot().phase === 'ended') {
      // 播完再播从头：mpv 已退出，重新起会话
      void this.open({
        connId: context.session.connId,
        path: context.session.path,
        startAt: 0,
        audioTrack: context.session.audioTrack,
        audioOnly: context.session.audioOnly,
        forceTier: 'C'
      }).catch((error: unknown) =>
        logger.warn(
          'player',
          `Tier C 重播失败：${error instanceof Error ? error.message : String(error)}`
        )
      )
      return
    }
    context.mpv?.setPaused(paused)
    this.state.report(paused ? 'pause' : 'playing')
    broadcast('evt:player-state', this.state.snapshot())
  }

  /**
   * 休眠唤醒 / 窗口聚焦必探活（PC-709）：有活动会话时用 `net.connect` 真实探测，
   * 僵尸监听即重建并换端口，reader 与分片缓存保持复用。
   */
  async revalidateProxy(): Promise<void> {
    if (!this.current) return
    try {
      await this.retrySource()
    } catch (error) {
      logger.warn(
        'player',
        `回环代理探活失败：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  /**
   * 代理自愈：系统休眠/挂起后回环监听可能失效，探活失败即重建并换端口。
   * 返回更新后的会话（URL 变化；无变化返回 null，交给降级流程）。
   */
  async retrySource(): Promise<PlayerSession | null> {
    const context = this.current
    if (!context) return null
    await this.proxy.ensureAlive()
    const resumeAt = Math.max(0, this.lastReportedTime || context.session.startAt)
    const freshProbeUrl = this.proxy.streamUrl(context.proxySession)
    if (context.session.engine === 'mpv') {
      // Tier C 的源地址是 mpv 的启动参数，不能热替换；端口没变就不动，
      // 避免窗口每次聚焦都把播放重新起一遍（§14.20 休眠唤醒恢复）。
      if (context.probeUrl === freshProbeUrl) return null
      logger.warn('player', `回环代理已重建，重启 Tier C(mpv) 并从 ${Math.round(resumeAt)}s 继续`)
      return await this.open({
        connId: context.session.connId,
        path: context.session.path,
        startAt: resumeAt,
        audioTrack: context.session.audioTrack,
        audioOnly: context.session.audioOnly,
        forceTier: 'C'
      })
    }
    let changed = false
    if (context.session.tier === 'A' && context.session.sourceUrl !== freshProbeUrl) {
      context.session.sourceUrl = freshProbeUrl
      context.session.startAt = resumeAt
      changed = true
    }
    // Tier B 的 remuxUrl 带 `start=`（当前进度），只要进度变化就会与旧 URL 不同；
    // 代理没重建时绝不能刷新地址，否则每次窗口聚焦都会重载流、卡顿并回退进度。
    if (context.session.tier === 'B' && context.probeUrl !== freshProbeUrl) {
      const remuxUrl = this.remuxUrlOf(context, resumeAt, context.session.audioTrack)
      if (remuxUrl !== context.session.remuxUrl) {
        context.session.remuxUrl = remuxUrl
        context.session.startAt = resumeAt
        changed = true
      }
    }
    if (!changed) return null
    context.probeUrl = freshProbeUrl
    broadcast('evt:player-session', context.session)
    logger.warn('player', '回环代理已重建，播放地址已刷新并重试一次')
    return context.session
  }

  /**
   * 渲染层 `<video>` 解码失败 → 请求下一层（A→B→C）。
   * 起播位置沿用当前进度，避免降级后回到 0 秒。
   */
  async fallback(tier: PlayerTier, at?: number): Promise<PlayerSession> {
    const context = this.current
    if (!context) throw new Error('当前没有播放会话')
    const caps = {
      ffmpeg: hasBinary('ffmpeg'),
      mpv: hasBinary('mpv'),
      transcodeAudio: settings.get('player.remuxAudioTranscode') === 'aac'
    }
    let target: PlayerTier | null = null
    if (tier === 'A') {
      target = canUseTierB(context.session.probe, caps) ? 'B' : caps.mpv ? 'C' : null
    } else if (tier === 'B') {
      target = caps.mpv ? 'C' : null
    }
    if (!target) {
      throw new Error(
        caps.mpv
          ? '没有可用的兼容播放层，可先下载到本地后用系统播放器打开'
          : missingBinaryMessage('mpv')
      )
    }

    const resumeAt =
      at !== undefined && at > 0 ? at : this.lastReportedTime || context.session.startAt
    logger.warn(
      'player',
      `Tier ${tier} 播放失败，降级到 Tier ${target}（${Math.round(resumeAt)}s）`
    )
    const session = await this.open({
      connId: context.session.connId,
      path: context.session.path,
      startAt: resumeAt,
      audioTrack: context.session.audioTrack,
      audioOnly: context.session.audioOnly,
      forceTier: target
    })
    session.warning =
      session.tier === 'B'
        ? '当前解码层不可用，已自动降级为重封装播放（Tier B）'
        : '已自动降级为兼容播放（Tier C，mpv）'
    broadcast('evt:player-session', session)
    return session
  }

  /** Tier C 截图：mpv 写临时文件 → 另存为 PNG */
  async screenshot(defaultName: string): Promise<{ path: string | null }> {
    const context = this.current
    if (!context || context.session.engine !== 'mpv' || !context.mpv) return { path: null }
    const dir = join(getAppPaths().cacheDir, 'screenshots')
    await mkdir(dir, { recursive: true })
    const file = join(
      dir,
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}.png`
    )
    context.mpv.screenshot(file)
    const deadline = Date.now() + 3000
    let bytes: Buffer | null = null
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 80))
      try {
        const current = await readFile(file)
        if (current.byteLength > 0) {
          bytes = current
          break
        }
      } catch {
        // mpv 尚未写完，继续等待
      }
    }
    if (!bytes) throw new Error('截图失败：mpv 未生成图片（音频模式下不可截图）')
    try {
      const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`
      return await images.saveAs(this.getWindow, dataUrl, defaultName)
    } finally {
      void rm(file, { force: true }).catch(() => undefined)
    }
  }

  private embeddedTrack(trackId: string): PlayerSubtitleTrack {
    const context = this.current
    if (!context) throw new Error('当前没有播放会话')
    const track = context.session.subtitleTracks.find((item) => item.id === trackId)
    if (!track) throw new Error('字幕轨不存在')
    return track
  }

  /** 读取字幕 → cue 列表 + 声明的字体族（外挂 / 内嵌统一出口） */
  async readSubtitle(trackId: string): Promise<SubtitleReadResult> {
    const context = this.current
    if (!context) throw new Error('当前没有播放会话')
    const cached = this.subtitleCache.get(trackId)
    if (cached) return cached
    const track = this.embeddedTrack(trackId)

    let text: string
    if (track.kind === 'external' && track.path) {
      const bytes = await this.collectTrackFile(context, track.path)
      text = decodeSubtitle(bytes, settings.get('player.embeddedSubtitleEncoding'))
    } else {
      if (track.streamIndex === undefined) throw new Error('字幕轨缺少流序号')
      const ffmpeg = resolveBinary('ffmpeg')
      if (!ffmpeg) throw new Error(missingBinaryMessage('ffmpeg'))
      const result = await extractEmbeddedSubtitle({
        ffmpegPath: ffmpeg,
        sourceUrl: context.probeUrl,
        streamIndex: track.streamIndex,
        encoding: settings.get('player.embeddedSubtitleEncoding')
      })
      text = result.text
    }
    const cues = parseSubtitle(text, track.format)
    const result: SubtitleReadResult = {
      cues,
      fonts: track.format === 'ass' || track.format === 'ssa' ? assFontNames(text) : []
    }
    this.subtitleCache.set(trackId, result)
    return result
  }

  private async collectTrackFile(context: SessionContext, path: string): Promise<Buffer> {
    const pieces: Buffer[] = []
    let total = 0
    for await (const chunk of context.adapter.readRange(path, {
      start: 0,
      end: 16 * MB,
      stallTimeoutMs: 15_000
    })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      pieces.push(buffer)
      total += buffer.byteLength
      if (total > 16 * MB) break
    }
    return Buffer.concat(pieces, total)
  }

  /** 手动加载外挂字幕 / 拖拽字幕进窗口 */
  async loadExternalSubtitle(_connId: string, path: string): Promise<PlayerSubtitleTrack> {
    const context = this.current
    if (!context) throw new Error('当前没有播放会话')
    if (!isSubtitleFile(path)) throw new Error('不是字幕文件')
    const normalized = normalizeVirtualPath(path)
    const name = fileNameOf(normalized)
    const ext = extensionOf(name)
    const track: PlayerSubtitleTrack = {
      id: `external:${normalized}`,
      label: name,
      kind: 'external',
      format: ext === 'vtt' ? 'vtt' : ext === 'ass' ? 'ass' : ext === 'ssa' ? 'ssa' : 'srt',
      path: normalized,
      isDefault: true,
      ...(subtitleLanguageOf(name) ? { language: subtitleLanguageOf(name) } : {})
    }
    if (!context.session.subtitleTracks.some((item) => item.id === track.id)) {
      context.session.subtitleTracks.push(track)
    }
    broadcast('evt:player-session', context.session)
    return track
  }

  async subtitleFonts(): Promise<{ url: string; fonts: string[] }> {
    const result = await subtitleFonts.ensure()
    return { url: 'app://cache/subtitleFonts', fonts: result.fonts }
  }

  /** 拖拽进窗口的字幕：渲染层读字节 → 主进程按内嵌编码解码后解析（不依赖连接路径） */
  async loadSubtitleBytes(name: string, bytes: Uint8Array): Promise<PlayerSubtitleTrack> {
    const context = this.current
    if (!context) throw new Error('当前没有播放会话')
    if (!isSubtitleFile(name)) throw new Error('不是字幕文件')
    const ext = extensionOf(name)
    const format = ext === 'vtt' ? 'vtt' : ext === 'ass' ? 'ass' : ext === 'ssa' ? 'ssa' : 'srt'
    const text = decodeSubtitle(Buffer.from(bytes), settings.get('player.embeddedSubtitleEncoding'))
    const cues = parseSubtitle(text, format)
    const track: PlayerSubtitleTrack = {
      id: `external:local:${name}:${Date.now().toString(36)}`,
      label: name,
      kind: 'external',
      format,
      isDefault: true,
      ...(subtitleLanguageOf(name) ? { language: subtitleLanguageOf(name) } : {})
    }
    this.subtitleCache.set(track.id, {
      cues,
      fonts: format === 'ass' || format === 'ssa' ? assFontNames(text) : []
    })
    context.session.subtitleTracks.push(track)
    broadcast('evt:player-session', context.session)
    return track
  }

  /**
   * 文件/目录移动或重命名后同步活动会话路径（含字节源与下一项）。
   * 否则后续进度上报仍按旧路径 UPSERT，会在改名后的新记录之外再生成一条旧路径记录。
   * notify=false 时只更新主进程内部路径（移动文件由渲染层 close 流程停止 mini）。
   */
  remapPath(connId: string, from: string, to: string, notify = true): void {
    const context = this.current
    if (!context || context.session.connId !== connId) return
    const session = context.session
    let changed = false
    const mapped = remapVirtualPath(session.path, from, to)
    if (mapped !== session.path) {
      session.path = mapped
      const name = fileNameOf(mapped)
      const baseName = name.replace(/\.[^.]+$/, '')
      const [author, ...titleParts] = baseName.split(' - ')
      session.name = name
      session.title = titleParts.length > 0 ? titleParts.join(' - ') : baseName
      if (titleParts.length > 0 && author) session.author = author
      else delete session.author
      context.proxySession.name = name
      context.reader.setPath(mapped)
      changed = true
    }
    if (session.next && session.next.connId === connId) {
      const nextPath = remapVirtualPath(session.next.path, from, to)
      if (nextPath !== session.next.path) {
        session.next.path = nextPath
        session.next.name = fileNameOf(nextPath)
        changed = true
      }
    }
    if (!changed) return
    if (notify) broadcast('evt:player-session', session)
    logger.info('player', `播放会话路径已同步：${session.path}`)
  }

  /** 文件被删除（含跨源移动后源文件移除）时终止指向它的会话，避免旧路径再次写回阅读记录 */
  closeIfRemoved(connId: string, paths: readonly string[]): void {
    const context = this.current
    if (!context || context.session.connId !== connId) return
    const path = context.session.path
    const removed = paths.some((raw) => {
      const clean = normalizeVirtualPath(raw)
      return clean === '/' || path === clean || path.startsWith(`${clean}/`)
    })
    if (removed) void this.close()
  }

  /**
   * 删除/移动前释放占用：目标正在播放时先终止会话、中止回环读流与子进程。
   * 部分 WebDAV/NAS 在文件仍被读取时对 MOVE/DELETE 返回 403/423，不先停播会稳定失败。
   */
  async releaseIfTouches(connId: string, paths: readonly string[]): Promise<boolean> {
    const context = this.current
    if (!context || context.session.connId !== connId) return false
    const path = context.session.path
    const touched = paths.some((raw) => {
      const clean = normalizeVirtualPath(raw)
      return clean === '/' || path === clean || path.startsWith(`${clean}/`)
    })
    if (!touched) return false
    const name = context.session.name
    await this.close()
    logger.info('player', `删除/移动前已停止播放并释放占用：${name}`)
    // 读流中止与子进程退出到服务端真正释放句柄之间有短暂延迟
    await new Promise((resolve) => setTimeout(resolve, 250))
    return true
  }

  saveProgress(progress: PlayerProgress): void {
    const context = this.current
    if (!context || !database.isOpen()) return
    const duration = progress.duration || context.session.duration
    const currentTime = Math.max(0, progress.currentTime)
    const percent =
      duration > 0
        ? Math.max(0, Math.min(1, currentTime / duration))
        : Math.max(0, Math.min(1, progress.percent))
    const finished = progress.finished || (duration > 0 && currentTime >= duration - 1)
    writePlayerProgress(database.connection, {
      connectionID: context.session.connId,
      filePath: context.session.path,
      mediaType: context.session.mediaType,
      title: context.session.title,
      cover: context.session.coverUrl ?? null,
      fileSize: context.session.size,
      modTime: context.modTime,
      progress: { currentTime, duration, percent, finished }
    })
    // 「正在阅读」自动刷新（PC-209）：统一广播，渲染层防抖重取
    broadcast('evt:progress-changed', {
      connId: context.session.connId,
      path: context.session.path
    })
  }

  async next(): Promise<PlayerSession> {
    const context = this.current
    if (!context?.session.next) throw new Error('没有下一个可播放项')
    return this.open({
      connId: context.session.next.connId,
      path: context.session.next.path
    })
  }

  async cacheUsage(): Promise<{ bytes: number; files: number; limitBytes: number }> {
    const cache = await this.createCache()
    const usage = await cache.usage()
    return {
      bytes: usage.bytes,
      files: usage.files,
      limitBytes: Math.max(64, settings.get('cache.totalLimitMB')) * MB
    }
  }

  async clearCache(): Promise<number> {
    mediaIndex.reset()
    const cache = await this.createCache()
    return cache.clear()
  }

  /** 应用退出统一清理（before-quit） */
  async dispose(): Promise<void> {
    await this.close()
    closePlayerOverlay()
    await this.proxy.close()
  }
}

export const players = new PlayerService()

/** 供测试 / 其他模块复用的纯辅助 */
export function isPlayableMedia(name: string): boolean {
  const type = mediaTypeOf(name)
  return type === 'video' || type === 'audio'
}
