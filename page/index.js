import { getDeviceInfo } from '@zos/device'
import { rmSync } from '@zos/fs'
import { setPageBrightTime, resetPageBrightTime } from '@zos/display'
import ui from '@zos/ui'
import { BasePage } from '@zeppos/zml/base-page'
import { FRAME_FILE_SOURCE, METHOD_NEXT_FRAME } from '../shared/protocol'
import { whenTransferFinished } from '../shared/transfer'

// Contract: 144 x 192 frames, shown doubled at 288 x 384.
const PREVIEW_WIDTH_PX = 288
const PREVIEW_HEIGHT_PX = 384
const FRAME_REQUEST_TIMEOUT_MS = 30000
const KEEP_SCREEN_ON_MS = 600000
const STATUS_TEXT_HEIGHT_PX = 40
const STATUS_TEXT_SIZE_PX = 22

Page(
  BasePage({
    onInit() {
      setPageBrightTime({ brightTime: KEEP_SCREEN_ON_MS })
      this.isPageActive = true
      this.isFrameRequestInFlight = false
      this.shownFramePath = null
      this.pendingReceivedFiles = new Map()
    },

    build() {
      const { width, height } = getDeviceInfo()
      const previewX = Math.round((width - PREVIEW_WIDTH_PX) / 2)
      const previewY = Math.round((height - PREVIEW_HEIGHT_PX) / 2) - STATUS_TEXT_HEIGHT_PX / 2

      this.previewStyle = { x: previewX, y: previewY, w: PREVIEW_WIDTH_PX, h: PREVIEW_HEIGHT_PX, auto_scale: true }
      this.previewImage = ui.createWidget(ui.widget.IMG, this.previewStyle)

      this.statusText = ui.createWidget(ui.widget.TEXT, {
        x: 0,
        y: previewY + PREVIEW_HEIGHT_PX,
        w: width,
        h: STATUS_TEXT_HEIGHT_PX,
        color: 0xffffff,
        text_size: STATUS_TEXT_SIZE_PX,
        align_h: ui.align.CENTER_H,
        align_v: ui.align.CENTER_V,
        text: 'Loopback test: loading…',
      })

      // Tap anywhere to fetch another frame and log its timing.
      const tapArea = ui.createWidget(ui.widget.FILL_RECT, { x: 0, y: 0, w: width, h: height, color: 0x000000, alpha: 0 })
      tapArea.addEventListener(ui.event.CLICK_UP, () => this.requestFrame())

      this.requestFrame()
    },

    showStatus(text) {
      if (this.isPageActive) this.statusText.setProperty(ui.prop.TEXT, text)
    },

    showFrame(path) {
      this.previewImage.setProperty(ui.prop.MORE, { ...this.previewStyle, src: path })
      const previousPath = this.shownFramePath
      this.shownFramePath = path
      if (previousPath && previousPath !== path) rmSync({ path: previousPath })
    },

    async requestFrame() {
      if (this.isFrameRequestInFlight) return
      this.isFrameRequestInFlight = true
      const startedAt = Date.now()
      try {
        const result = await this.request({ method: METHOD_NEXT_FRAME }, { timeout: FRAME_REQUEST_TIMEOUT_MS })
        if (result?.error) {
          this.error('Loopback test failed:', result.error)
          this.showStatus('FAIL: ' + result.error)
          return
        }
        const totalMs = Date.now() - startedAt
        this.log(
          'frame', result.frameId,
          'download', result.downloadMs, 'convert', result.convertMs,
          'transfer', result.transferMs, 'total', totalMs,
        )
        this.showStatus('OK #' + result.frameId + ' in ' + totalMs + ' ms')
      } catch (error) {
        this.error('Frame request failed:', error)
        this.showStatus('FAIL: ' + (error?.message || String(error)))
      } finally {
        this.isFrameRequestInFlight = false
      }
    },

    onReceivedFile(file) {
      if (file.params?.source !== FRAME_FILE_SOURCE || this.pendingReceivedFiles.has(file)) return
      const detach = whenTransferFinished(file, (error) => {
        this.pendingReceivedFiles.delete(file)
        if (error) {
          this.error('Frame receive failed:', error)
          return
        }
        if (this.isPageActive && file.filePath) this.showFrame(file.filePath)
        else if (file.filePath) rmSync({ path: file.filePath })
      })
      this.pendingReceivedFiles.set(file, detach)
    },

    onDestroy() {
      this.isPageActive = false
      for (const detach of this.pendingReceivedFiles.values()) detach()
      this.pendingReceivedFiles.clear()
      if (this.shownFramePath) rmSync({ path: this.shownFramePath })
      resetPageBrightTime()
    },
  }),
)
