import { getDeviceInfo } from '@zos/device'
import { rmSync } from '@zos/fs'
import { setPageBrightTime, resetPageBrightTime } from '@zos/display'
import ui from '@zos/ui'
import { BasePage } from '@zeppos/zml/base-page'
import { FRAME_FILE_SOURCE, METHOD_START_STREAM, METHOD_STOP_STREAM, STREAM_LEASE_MS } from '../shared/protocol'
import { whenTransferFinished } from '../shared/transfer'

// Contract: 96 x 128 frames, scaled up 3x to 288 x 384 (auto_scale).
const PREVIEW_WIDTH_PX = 288
const PREVIEW_HEIGHT_PX = 384
const STREAM_REQUEST_TIMEOUT_MS = 5000
// Renew the stream well before its lease runs out, so one lost message does not stop it.
const STREAM_RENEW_INTERVAL_MS = STREAM_LEASE_MS / 3
const KEEP_SCREEN_ON_MS = 600000
const STATUS_TEXT_HEIGHT_PX = 40
const STATUS_TEXT_SIZE_PX = 22
const MEASUREMENT_FRAME_COUNT = 100
// A measurement with no new frame for this long ends with what it has.
const MEASUREMENT_STALL_MS = 10000
const RESULTS_TEXT_SIZE_PX = 24
const RESULTS_MARGIN_PX = 70
const MILLISECONDS_PER_SECOND = 1000
// Step names in each frame's params, plus the gap between arrivals seen by the watch.
const TIMED_STEPS = ['downloadMs', 'transferMs', 'gapMs']

/** Median and worst value of a list of numbers, or null for an empty list. */
function medianAndWorst(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2)
  return { median, worst: sorted[sorted.length - 1] }
}

/** Per-step median and worst time, and the frame rate, of the measured frames. */
function summarizeTimings(frameTimings, elapsedMs) {
  const perStep = {}
  for (const step of TIMED_STEPS) {
    const values = frameTimings.map((timing) => timing[step]).filter((value) => typeof value === 'number')
    perStep[step] = medianAndWorst(values)
  }
  const framesPerSecond = (frameTimings.length * MILLISECONDS_PER_SECOND) / elapsedMs
  return { perStep, framesPerSecond }
}

function formatSummary(summary, frameCount, failureCount) {
  const lines = [
    frameCount + ' ok, ' + failureCount + ' failed',
    summary.framesPerSecond.toFixed(2) + ' fps',
    'median / worst ms',
  ]
  for (const step of TIMED_STEPS) {
    const timing = summary.perStep[step]
    const label = step.replace('Ms', '')
    lines.push(label + ' ' + (timing ? timing.median + ' / ' + timing.worst : '-'))
  }
  return lines.join('\n')
}

Page(
  BasePage({
    onInit() {
      setPageBrightTime({ brightTime: KEEP_SCREEN_ON_MS })
      this.isPageActive = true
      this.shownFramePath = null
      this.pendingReceivedFiles = new Map()
      this.renewTimer = null
      this.lastFrameArrivedAt = null
      this.measurement = null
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
        text: 'Starting stream…',
      })

      this.resultsText = ui.createWidget(ui.widget.TEXT, {
        x: RESULTS_MARGIN_PX,
        y: RESULTS_MARGIN_PX,
        w: width - 2 * RESULTS_MARGIN_PX,
        h: height - 2 * RESULTS_MARGIN_PX,
        color: 0xffffff,
        text_size: RESULTS_TEXT_SIZE_PX,
        align_h: ui.align.CENTER_H,
        align_v: ui.align.CENTER_V,
        text_style: ui.text_style.WRAP,
        text: '',
      })
      this.resultsText.setProperty(ui.prop.VISIBLE, false)

      // Tap anywhere to measure the next MEASUREMENT_FRAME_COUNT frames.
      const tapArea = ui.createWidget(ui.widget.FILL_RECT, { x: 0, y: 0, w: width, h: height, color: 0x000000, alpha: 0 })
      tapArea.addEventListener(ui.event.CLICK_UP, () => this.startMeasurement())

      this.keepStreamAlive()
    },

    /** Starts the stream now and renews its lease until the page closes. */
    keepStreamAlive() {
      if (!this.isPageActive) return
      this.request({ method: METHOD_START_STREAM }, { timeout: STREAM_REQUEST_TIMEOUT_MS }).catch((error) => {
        this.error('Stream start/renew failed:', error?.message || String(error))
        if (this.lastFrameArrivedAt === null) this.showStatus('FAIL: ' + (error?.message || String(error)))
      })
      this.checkMeasurementStall()
      this.renewTimer = setTimeout(() => this.keepStreamAlive(), STREAM_RENEW_INTERVAL_MS)
    },

    /** Shows the summary in place of the preview; an empty text shows the preview again. */
    showResults(text) {
      if (!this.isPageActive) return
      const hasResults = text !== ''
      this.resultsText.setProperty(ui.prop.TEXT, text)
      this.resultsText.setProperty(ui.prop.VISIBLE, hasResults)
      this.previewImage.setProperty(ui.prop.VISIBLE, !hasResults)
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

    startMeasurement() {
      if (this.measurement) return
      this.showResults('')
      this.measurement = { startedAt: Date.now(), frameTimings: [], failureCount: 0 }
      this.showStatus('Measuring 0/' + MEASUREMENT_FRAME_COUNT + '…')
    },

    /** Records one arrived frame (or failure) in the running measurement, if any. */
    recordFrameForMeasurement(timing, failureCount) {
      const measurement = this.measurement
      if (!measurement) return
      measurement.failureCount += failureCount
      if (timing) measurement.frameTimings.push(timing)
      const frameCount = measurement.frameTimings.length
      if (frameCount >= MEASUREMENT_FRAME_COUNT) this.finishMeasurement()
      else this.showStatus('Measuring ' + frameCount + '/' + MEASUREMENT_FRAME_COUNT + '…')
    },

    checkMeasurementStall() {
      const measurement = this.measurement
      if (!measurement) return
      const lastActivityAt = Math.max(measurement.startedAt, this.lastFrameArrivedAt ?? 0)
      if (Date.now() - lastActivityAt > MEASUREMENT_STALL_MS) this.finishMeasurement()
    },

    finishMeasurement() {
      const { startedAt, frameTimings, failureCount } = this.measurement
      this.measurement = null
      if (!this.isPageActive) return
      if (frameTimings.length === 0) {
        this.showStatus('FAIL: no frames arrived')
        return
      }
      // Up to the last arrival, so a stalled stream does not count its idle time.
      const elapsedMs = this.lastFrameArrivedAt - startedAt
      const summary = summarizeTimings(frameTimings, elapsedMs)
      const summaryText = formatSummary(summary, frameTimings.length, failureCount)
      this.log('Measurement summary:\n' + summaryText)
      this.showResults(summaryText)
      this.showStatus('Done. Tap to measure again')
    },

    onFrameArrived(file) {
      const params = file.params || {}
      const arrivedAt = Date.now()
      const gapMs = this.lastFrameArrivedAt === null ? null : arrivedAt - this.lastFrameArrivedAt
      this.lastFrameArrivedAt = arrivedAt
      this.showFrame(file.filePath)

      const timing = {
        frameId: params.frameId,
        downloadMs: params.downloadMs,
        transferMs: params.previousTransferMs,
        gapMs,
      }
      this.log(
        'frame', timing.frameId,
        'download', timing.downloadMs,
        'previous transfer', timing.transferMs, 'gap', timing.gapMs,
      )
      if (this.measurement) this.recordFrameForMeasurement(timing, params.failedSinceLastFrame || 0)
      else this.showStatus('Live #' + timing.frameId + '. Tap to measure')
    },

    onReceivedFile(file) {
      if (file.params?.source !== FRAME_FILE_SOURCE || this.pendingReceivedFiles.has(file)) return
      const detach = whenTransferFinished(file, (error) => {
        this.pendingReceivedFiles.delete(file)
        if (error) {
          this.error('Frame receive failed:', error)
          this.recordFrameForMeasurement(null, 1)
          return
        }
        if (this.isPageActive && file.filePath) this.onFrameArrived(file)
        else if (file.filePath) rmSync({ path: file.filePath })
      })
      this.pendingReceivedFiles.set(file, detach)
    },

    onDestroy() {
      this.isPageActive = false
      if (this.renewTimer) clearTimeout(this.renewTimer)
      // Best effort: if this is lost, the stream lease runs out on its own.
      this.request({ method: METHOD_STOP_STREAM }, { timeout: STREAM_REQUEST_TIMEOUT_MS }).catch(() => {})
      for (const detach of this.pendingReceivedFiles.values()) detach()
      this.pendingReceivedFiles.clear()
      if (this.shownFramePath) rmSync({ path: this.shownFramePath })
      resetPageBrightTime()
    },
  }),
)
