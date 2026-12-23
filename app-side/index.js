import { BaseSideService } from '@zeppos/zml/base-side'
import { AKAS_BASHI_TOKEN } from '../shared/secrets'
import { FRAME_FILE_SOURCE, METHOD_START_STREAM, METHOD_STOP_STREAM, STREAM_LEASE_MS } from '../shared/protocol'
import { whenTransferFinished } from '../shared/transfer'

const PHONE_SERVER_URL = 'http://127.0.0.1:8765'
const TOKEN_HEADER = 'X-AkasBashi-Token'
// The phone app already encodes this in the watch's own image format, so the
// frame goes to the watch unchanged, with no image.convert step.
const WATCH_FRAME_URL = PHONE_SERVER_URL + '/v1/frame.tga'
const DOWNLOAD_TIMEOUT_MS = 5000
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
      if (statusCode !== 200) return reject(new Error('Download HTTP status ' + statusCode))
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
    },

    onRequest(request, reply) {
      // Leave other methods to built-in plugins.
      if (request.method === METHOD_START_STREAM) {
        this.renewStreamLease()
        reply(null, { streaming: true })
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
          this.error('Frame preparation failed', prepared.error)
          await removeFiles(this, prepared.temporaryPaths)
          await wait(RETRY_DELAY_MS)
          preparing = this.prepareFrame()
          continue
        }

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
