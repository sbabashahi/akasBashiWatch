import { getDeviceInfo } from '@zos/device'
import { closeSync, O_RDONLY, openSync, readSync, rmSync } from '@zos/fs'
import { setPageBrightTime, resetPageBrightTime } from '@zos/display'
import { Vibrator } from '@zos/sensor'
import ui from '@zos/ui'
import { BasePage } from '@zeppos/zml/base-page'
import {
  FRAME_FILE_SOURCE,
  METHOD_CAPTURE,
  METHOD_START_STREAM,
  METHOD_STOP_STREAM,
  PHONE_PROBLEM_UNREACHABLE,
  STREAM_LEASE_MS,
} from '../shared/protocol'
import { whenTransferFinished } from '../shared/transfer'

// Contract: 144 x 192 frames (192 x 144 when the phone is sideways), shown at 2x.
const PREVIEW_SCALE = 2
const PORTRAIT_FRAME = { width: 144, height: 192 }
const STREAM_REQUEST_TIMEOUT_MS = 5000
const CAPTURE_REQUEST_TIMEOUT_MS = 10000
// Renew the stream well before its lease runs out, so one lost message does not stop it.
const STREAM_RENEW_INTERVAL_MS = STREAM_LEASE_MS / 3
// Show what is wrong on the phone once no frame has arrived for this long.
const FRAME_LATE_MS = 3000
const KEEP_SCREEN_ON_MS = 600000
const STATUS_TEXT_HEIGHT_PX = 40
const STATUS_TEXT_SIZE_PX = 22
// Dark strip behind status messages, which sit over the bottom of the preview.
const STATUS_BACKGROUND_COLOR = 0x000000
const STATUS_BACKGROUND_ALPHA = 170
// Short notices such as "Photo taken" disappear after this long.
const NOTICE_DURATION_MS = 2000
const SHUTTER_SIZE_PX = 80
const SHUTTER_GAP_PX = 6
const SHUTTER_COLOR = 0xffffff
const SHUTTER_PRESSED_COLOR = 0xaaaaaa
const SHUTTER_BUSY_COLOR = 0x555555
// Counted down on the watch (3, 2, 1) before the phone takes the photo.
const COUNTDOWN_SECONDS = 3
const COUNTDOWN_SIZE_PX = 180
const COUNTDOWN_TEXT_SIZE_PX = 130
const MEASUREMENT_FRAME_COUNT = 100
// A measurement with no new frame for this long ends with what it has.
const MEASUREMENT_STALL_MS = 10000
const RESULTS_TEXT_SIZE_PX = 24
const RESULTS_MARGIN_PX = 70
const MILLISECONDS_PER_SECOND = 1000
// Step names in each frame's params, plus the gap between arrivals seen by the watch.
const TIMED_STEPS = ['downloadMs', 'transferMs', 'gapMs']

// Watch image header (see the phone's WatchImageEncoder): height at byte 14
// (u16), real width in the image ID field at byte 22 (u32), little-endian.
const IMAGE_HEADER_SIZE = 26
const IMAGE_HEIGHT_OFFSET = 14
const IMAGE_REAL_WIDTH_OFFSET = 22

// What to tell the user for each phone problem (see the shared contract).
const PROBLEM_MESSAGES = {
  // The phone app runs its server only while Google Camera is open.
  [PHONE_PROBLEM_UNREACHABLE]: 'Open the camera on phone',
  camera_not_open: 'Open the camera on phone',
  phone_locked: 'Unlock your phone',
  service_off: 'Turn on Akas Bashi access',
}

function problemMessage(problem) {
  return PROBLEM_MESSAGES[problem] || 'Phone problem: ' + problem
}

/** A request id that is unique enough for one watch: time plus a random part. */
function newRequestId() {
  return Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36)
}

/** Width and height of a received frame, read from its header; null if unreadable. */
function readFrameSize(path) {
  const fd = openSync({ path, flag: O_RDONLY })
  const header = new ArrayBuffer(IMAGE_HEADER_SIZE)
  readSync({ fd, buffer: header })
  closeSync({ fd })
  const view = new DataView(header)
  const width = view.getUint32(IMAGE_REAL_WIDTH_OFFSET, true)
  const height = view.getUint16(IMAGE_HEIGHT_OFFSET, true)
  return width > 0 && height > 0 ? { width, height } : null
}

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

/**
 * Where the preview, status strip and shutter go. The preview is centred:
 * on the 480 px round screen its corners then land on the screen's edge
 * (288 x 384 has a half-diagonal of 240 px), so none of the image is cut
 * off. Status messages sit over the bottom of the preview. Portrait: shutter
 * at the right edge. Landscape: shutter under the preview, centred, where
 * the round screen is still wide enough.
 */
function layoutFor(isLandscape, screenWidth, screenHeight) {
  const frame = isLandscape ? { width: PORTRAIT_FRAME.height, height: PORTRAIT_FRAME.width } : PORTRAIT_FRAME
  const previewWidth = frame.width * PREVIEW_SCALE
  const previewHeight = frame.height * PREVIEW_SCALE
  const previewX = Math.round((screenWidth - previewWidth) / 2)
  const previewY = Math.round((screenHeight - previewHeight) / 2)
  const shutter = isLandscape
    ? { x: Math.round((screenWidth - SHUTTER_SIZE_PX) / 2), y: previewY + previewHeight + SHUTTER_GAP_PX }
    : { x: previewX + previewWidth + SHUTTER_GAP_PX, y: Math.round((screenHeight - SHUTTER_SIZE_PX) / 2) }
  return {
    preview: { x: previewX, y: previewY, w: previewWidth, h: previewHeight, auto_scale: true },
    status: { x: previewX, y: previewY + previewHeight - STATUS_TEXT_HEIGHT_PX, w: previewWidth, h: STATUS_TEXT_HEIGHT_PX },
    shutter: { ...shutter, w: SHUTTER_SIZE_PX, h: SHUTTER_SIZE_PX, radius: SHUTTER_SIZE_PX / 2 },
  }
}

Page(
  BasePage({
    onInit() {
      setPageBrightTime({ brightTime: KEEP_SCREEN_ON_MS })
      this.isPageActive = true
      this.isLandscape = false
      this.shownFramePath = null
      this.pendingReceivedFiles = new Map()
      this.renewTimer = null
      this.lastFrameArrivedAt = null
      this.phoneProblem = null
      this.isCapturing = false
      this.noticeTimer = null
      this.countdownTimer = null
      this.measurement = null
      this.vibrator = new Vibrator()
    },

    build() {
      const { width, height } = getDeviceInfo()
      this.screenSize = { width, height }
      const layout = layoutFor(this.isLandscape, width, height)

      // Tap the preview to measure the next MEASUREMENT_FRAME_COUNT frames.
      const tapArea = ui.createWidget(ui.widget.FILL_RECT, { x: 0, y: 0, w: width, h: height, color: 0x000000, alpha: 0 })
      tapArea.addEventListener(ui.event.CLICK_UP, () => this.startMeasurement())

      this.previewImage = ui.createWidget(ui.widget.IMG, layout.preview)

      this.statusBackground = ui.createWidget(ui.widget.FILL_RECT, {
        ...layout.status,
        color: STATUS_BACKGROUND_COLOR,
        alpha: STATUS_BACKGROUND_ALPHA,
      })

      this.statusText = ui.createWidget(ui.widget.TEXT, {
        ...layout.status,
        color: 0xffffff,
        text_size: STATUS_TEXT_SIZE_PX,
        align_h: ui.align.CENTER_H,
        align_v: ui.align.CENTER_V,
        text: 'Starting stream…',
      })

      this.shutterButton = ui.createWidget(ui.widget.BUTTON, {
        ...layout.shutter,
        normal_color: SHUTTER_COLOR,
        press_color: SHUTTER_PRESSED_COLOR,
        text: '',
        click_func: () => this.startCountdown(),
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

      // The preview is centred in both orientations, so the countdown never moves.
      const countdownArea = {
        x: Math.round((width - COUNTDOWN_SIZE_PX) / 2),
        y: Math.round((height - COUNTDOWN_SIZE_PX) / 2),
        w: COUNTDOWN_SIZE_PX,
        h: COUNTDOWN_SIZE_PX,
      }
      this.countdownBackground = ui.createWidget(ui.widget.FILL_RECT, {
        ...countdownArea,
        radius: COUNTDOWN_SIZE_PX / 2,
        color: STATUS_BACKGROUND_COLOR,
        alpha: STATUS_BACKGROUND_ALPHA,
      })
      this.countdownText = ui.createWidget(ui.widget.TEXT, {
        ...countdownArea,
        color: 0xffffff,
        text_size: COUNTDOWN_TEXT_SIZE_PX,
        align_h: ui.align.CENTER_H,
        align_v: ui.align.CENTER_V,
        text: '',
      })
      this.showCountdown('')

      this.keepStreamAlive()
    },

    /** Moves the preview, status line and shutter for a portrait or landscape frame. */
    applyLayout(isLandscape) {
      if (isLandscape === this.isLandscape) return
      this.isLandscape = isLandscape
      // The preview moves with the next frame (see showFrame).
      const { status } = this.currentLayout()
      this.statusBackground.setProperty(ui.prop.MORE, status)
      this.statusText.setProperty(ui.prop.MORE, status)
      this.setShutterColor(this.isCapturing ? SHUTTER_BUSY_COLOR : SHUTTER_COLOR)
    },

    currentLayout() {
      return layoutFor(this.isLandscape, this.screenSize.width, this.screenSize.height)
    },

    /** Sets the shutter's colour; its position is sent too, so it stays in place. */
    setShutterColor(color) {
      this.shutterButton.setProperty(ui.prop.MORE, { ...this.currentLayout().shutter, normal_color: color })
    },

    /** Starts the stream now and renews its lease until the page closes. */
    keepStreamAlive() {
      if (!this.isPageActive) return
      this.request({ method: METHOD_START_STREAM }, { timeout: STREAM_REQUEST_TIMEOUT_MS })
        .then((reply) => {
          this.phoneProblem = reply?.problem || null
          this.showProblemIfFramesStopped()
        })
        .catch((error) => {
          this.error('Stream start/renew failed:', error?.message || String(error))
          if (this.lastFrameArrivedAt === null) this.showStatus('FAIL: ' + (error?.message || String(error)))
        })
      this.checkMeasurementStall()
      this.renewTimer = setTimeout(() => this.keepStreamAlive(), STREAM_RENEW_INTERVAL_MS)
    },

    showProblemIfFramesStopped() {
      if (!this.phoneProblem || this.measurement || this.isCapturing) return
      const isFrameLate = this.lastFrameArrivedAt === null || Date.now() - this.lastFrameArrivedAt > FRAME_LATE_MS
      if (isFrameLate) this.showStatus(problemMessage(this.phoneProblem))
    },

    /** Shows the summary in place of the preview; an empty text shows the preview again. */
    showResults(text) {
      if (!this.isPageActive) return
      const hasResults = text !== ''
      this.resultsText.setProperty(ui.prop.TEXT, text)
      this.resultsText.setProperty(ui.prop.VISIBLE, hasResults)
      this.previewImage.setProperty(ui.prop.VISIBLE, !hasResults)
    },

    /** Shows a message over the bottom of the preview; an empty text hides the strip. */
    showStatus(text) {
      if (!this.isPageActive) return
      if (this.noticeTimer) clearTimeout(this.noticeTimer)
      this.noticeTimer = null
      const isVisible = text !== ''
      this.statusText.setProperty(ui.prop.TEXT, text)
      this.statusText.setProperty(ui.prop.VISIBLE, isVisible)
      this.statusBackground.setProperty(ui.prop.VISIBLE, isVisible)
    },

    /** Shows a message for NOTICE_DURATION_MS, then hides it. */
    showNotice(text) {
      this.showStatus(text)
      this.noticeTimer = setTimeout(() => {
        this.noticeTimer = null
        this.showStatus('')
      }, NOTICE_DURATION_MS)
    },

    /** Shows a large number over the preview; an empty text hides it. */
    showCountdown(text) {
      const isVisible = text !== ''
      this.countdownText.setProperty(ui.prop.TEXT, text)
      this.countdownBackground.setProperty(ui.prop.VISIBLE, isVisible)
      this.countdownText.setProperty(ui.prop.VISIBLE, isVisible)
    },

    /** Counts down, then takes a photo. Ignored until the previous photo is done. */
    startCountdown() {
      if (this.isCapturing) return
      this.isCapturing = true
      this.vibrator.start()
      this.setShutterColor(SHUTTER_BUSY_COLOR)
      this.countDownFrom(COUNTDOWN_SECONDS)
    },

    countDownFrom(secondsLeft) {
      this.countdownTimer = null
      if (secondsLeft === 0) {
        this.showCountdown('')
        this.takePhoto()
        return
      }
      this.showCountdown(String(secondsLeft))
      this.countdownTimer = setTimeout(() => this.countDownFrom(secondsLeft - 1), MILLISECONDS_PER_SECOND)
    },

    /** Presses the phone's shutter once, at the end of the countdown. */
    takePhoto() {
      this.showStatus('Taking photo…')
      const requestId = newRequestId()
      this.request({ method: METHOD_CAPTURE, params: { requestId } }, { timeout: CAPTURE_REQUEST_TIMEOUT_MS })
        .then((reply) => {
          if (reply?.state === 'done') this.showNotice('Photo taken')
          else if (reply?.problem) this.showNotice(problemMessage(reply.problem))
          else this.showNotice('Photo not taken')
        })
        .catch((error) => {
          this.error('Capture failed:', error?.message || String(error))
          this.showNotice('Photo not taken')
        })
        .then(() => {
          this.isCapturing = false
          if (this.isPageActive) this.setShutterColor(SHUTTER_COLOR)
        })
    },

    showFrame(path) {
      let frameSize = null
      try {
        frameSize = readFrameSize(path)
      } catch (error) {
        this.error('Cannot read frame size, keeping the layout:', error?.message || String(error))
      }
      if (frameSize) this.applyLayout(frameSize.width > frameSize.height)

      this.previewImage.setProperty(ui.prop.MORE, { ...this.currentLayout().preview, src: path })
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
      this.showNotice('Done. Tap to measure again')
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
      // Frames are flowing again: clear a problem or start-up message, but
      // leave a notice or the capture message until it is done.
      else if (!this.isCapturing && !this.noticeTimer) this.showStatus('')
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
      if (this.noticeTimer) clearTimeout(this.noticeTimer)
      // Leaving the page during the countdown cancels the photo.
      if (this.countdownTimer) clearTimeout(this.countdownTimer)
      // Best effort: if this is lost, the stream lease runs out on its own.
      this.request({ method: METHOD_STOP_STREAM }, { timeout: STREAM_REQUEST_TIMEOUT_MS }).catch(() => {})
      for (const detach of this.pendingReceivedFiles.values()) detach()
      this.pendingReceivedFiles.clear()
      if (this.shownFramePath) rmSync({ path: this.shownFramePath })
      resetPageBrightTime()
    },
  }),
)
