import { BaseSideService } from '@zeppos/zml/base-side'
import { AKAS_BASHI_TOKEN } from '../shared/secrets'
import {
  FRAME_FILE_SOURCE,
  METHOD_CAPTURE,
  METHOD_START_STREAM,
  METHOD_STOP_STREAM,
  PHONE_PROBLEM_UNREACHABLE,
  STREAM_LEASE_MS,
} from '../shared/protocol'
import { whenTransferFinished } from '../shared/transfer'

const PHONE_SERVER_URL = 'http://127.0.0.1:8765'
const TOKEN_HEADER = 'X-AkasBashi-Token'
// The phone app already encodes this in the watch's own image format, so the
// frame goes to the watch unchanged, with no image.convert step.
const WATCH_FRAME_URL = PHONE_SERVER_URL + '/v1/frame.tga'
const STATUS_URL = PHONE_SERVER_URL + '/v1/status'
const CAPTURE_URL = PHONE_SERVER_URL + '/v1/capture'
const DOWNLOAD_TIMEOUT_MS = 5000
const PHONE_REQUEST_TIMEOUT_MS = 5000
// The phone answers 204 when it has no frame to send; /v1/status says why.
const HTTP_NO_CONTENT = 204
// Pause before trying again when a frame could not be prepared or sent.
const RETRY_DELAY_MS = 500

// One slot for the frame being sent, one for the frame being prepared.
const FRAME_SLOT_COUNT = 2

function downloadFrame(service, fileName) {
  return new Promise((resolve, reject) => {
    const task = service.download(WATCH_FRAME_URL, {
      headers: { [TOKEN_HEADER]: AKAS_BASHI_TOKEN },
      filePath: fileName,
      timeout: DOWNLOAD_TIMEOUT_MS,
    })
    task.onFail = (error) => reject(new Error('Download failed: ' + (error?.message || JSON.stringify(error))))
    task.onSuccess = (result) => {
      const statusCode = result?.statusCode
      const filePath = result?.filePath || result?.tempFilePath
      if (statusCode !== 200) {
        const error = new Error('Download HTTP status ' + statusCode)
        error.statusCode = statusCode
        return reject(error)
      }
      if (!filePath) return reject(new Error('Download returned no file path'))
      resolve(filePath)
    }
  })
}

function sendFileToWatch(service, path, params) {
  return new Promise((resolve, reject) => {
    const task = service.sendFile(path, params)
    whenTransferFinished(task, (error) => (error ? reject(error) : resolve()))
  })
}

async function removeFiles(service, paths) {
  for (const path of paths) {
    try {
      await fs.removeFile(path)
    } catch (error) {
      service.error('Cannot remove temporary file', path, error)
    }
  }
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** A phone API reply body as an object: the Side Service may get it as text. */
function parseBody(body) {
  if (typeof body !== 'string') return body || {}
  try {
    return JSON.parse(body)
  } catch (error) {
    return {}
  }
}

/** Resolves to the error, or to null on success: never rejects. */
function errorOf(promise) {
  return promise.then(
    () => null,
    (error) => error || new Error('Unknown error'),
  )
}

AppSideService(
  BaseSideService({
    onInit() {
      this.frameCounter = 0
      this.streamLeaseEndsAt = 0
      this.isStreaming = false
      this.phoneProblem = null
    },

    onRequest(request, reply) {
      // Leave other methods to built-in plugins.
      if (request.method === METHOD_START_STREAM) {
        this.renewStreamLease()
        reply(null, { streaming: true, problem: this.phoneProblem })
      } else if (request.method === METHOD_CAPTURE) {
        this.capturePhoto(request.params?.requestId).then(
          (result) => reply(null, result),
          (error) => {
            this.error('Capture request failed', error)
            reply(null, { problem: PHONE_PROBLEM_UNREACHABLE })
          },
        )
      } else if (request.method === METHOD_STOP_STREAM) {
        this.streamLeaseEndsAt = 0
        reply(null, { streaming: false })
      }
    },

    renewStreamLease() {
      this.streamLeaseEndsAt = Date.now() + STREAM_LEASE_MS
      if (!this.isStreaming) {
        this.isStreaming = true
        this.streamFrames()
          .catch((error) => this.error('Frame stream stopped by an error', error))
          .then(() => {
            this.isStreaming = false
          })
      }
    },

    isStreamLeaseActive() {
      return Date.now() < this.streamLeaseEndsAt
    },

    /**
     * Phone server -> Side Service -> watch, without waiting to be asked:
     * while one frame is on its way to the watch, the next one is downloaded.
     * Runs until the stream lease ends.
     */
    async streamFrames() {
      this.log('Frame stream started')
      let failedSinceLastSentFrame = 0
      let previousTransferMs = null
      let preparing = this.prepareFrame()

      while (this.isStreamLeaseActive()) {
        const prepared = await preparing
        if (prepared.error) {
          failedSinceLastSentFrame++
          this.phoneProblem = await this.findPhoneProblem(prepared.error)
          this.error('Frame preparation failed', prepared.error, 'phone problem', this.phoneProblem)
          await removeFiles(this, prepared.temporaryPaths)
          await wait(RETRY_DELAY_MS)
          preparing = this.prepareFrame()
          continue
        }

        this.phoneProblem = null
        const transferStartedAt = Date.now()
        const sending = errorOf(
          sendFileToWatch(this, prepared.path, {
            source: FRAME_FILE_SOURCE,
            frameId: prepared.frameId,
            downloadMs: prepared.downloadMs,
            // A frame's own transfer time is known only after it arrives, so
            // each frame carries the time of the one before it.
            previousTransferMs,
            failedSinceLastFrame: failedSinceLastSentFrame,
          }),
        )
        preparing = this.prepareFrame()
        const sendError = await sending
        await removeFiles(this, prepared.temporaryPaths)

        if (sendError) {
          failedSinceLastSentFrame++
          previousTransferMs = null
          this.error('Frame transfer failed', sendError)
          await wait(RETRY_DELAY_MS)
        } else {
          failedSinceLastSentFrame = 0
          previousTransferMs = Date.now() - transferStartedAt
        }
      }

      // The frame prepared last is never sent: clean it up.
      const leftOver = await preparing
      await removeFiles(this, leftOver.temporaryPaths)
      this.log('Frame stream stopped')
    },

    /** Why the phone sent no frame: its status state, or 'unreachable'. */
    async findPhoneProblem(downloadError) {
      if (downloadError?.statusCode !== HTTP_NO_CONTENT) return PHONE_PROBLEM_UNREACHABLE
      try {
        const response = await this.fetch({
          url: STATUS_URL,
          method: 'GET',
          headers: { [TOKEN_HEADER]: AKAS_BASHI_TOKEN },
          timeout: PHONE_REQUEST_TIMEOUT_MS,
        })
        return parseBody(response.body).state || PHONE_PROBLEM_UNREACHABLE
      } catch (error) {
        return PHONE_PROBLEM_UNREACHABLE
      }
    },

    /**
     * Asks the phone to press the shutter once for `requestId`. A repeated
     * requestId never takes a second photo, so this is safe to retry.
     */
    async capturePhoto(requestId) {
      const response = await this.fetch({
        url: CAPTURE_URL,
        method: 'POST',
        headers: { [TOKEN_HEADER]: AKAS_BASHI_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, timerSec: 0 }),
        timeout: PHONE_REQUEST_TIMEOUT_MS,
      })
      const body = parseBody(response.body)
      this.log('Capture', requestId, 'HTTP', response.status, JSON.stringify(body))
      if (body.state) return { state: body.state }
      return { problem: body.error || PHONE_PROBLEM_UNREACHABLE }
    },

    /**
     * Downloads one frame. Never rejects: on failure the result has `error`,
     * and `temporaryPaths` lists what to remove either way.
     */
    async prepareFrame() {
      const frameId = ++this.frameCounter
      const slot = frameId % FRAME_SLOT_COUNT
      const temporaryPaths = []
      const frame = { frameId, temporaryPaths, error: null }

      try {
        const startedAt = Date.now()
        // Named .png like the images Zeus builds, which hold this same format.
        frame.path = await downloadFrame(this, 'akas-frame-' + slot + '.png')
        temporaryPaths.push(frame.path)
        frame.downloadMs = Date.now() - startedAt
      } catch (error) {
        frame.error = error
      }
      return frame
    },
  }),
)
