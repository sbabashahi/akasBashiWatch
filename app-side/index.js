import { BaseSideService } from '@zeppos/zml/base-side'
import { AKAS_BASHI_TOKEN } from '../shared/secrets'
import { FRAME_FILE_SOURCE, METHOD_NEXT_FRAME } from '../shared/protocol'
import { whenTransferFinished } from '../shared/transfer'

const PHONE_SERVER_URL = 'http://127.0.0.1:8765'
const TOKEN_HEADER = 'X-AkasBashi-Token'
const DOWNLOAD_TIMEOUT_MS = 5000
const CONVERT_TIMEOUT_MS = 5000

// Two alternating names, so a new frame never overwrites one still in use.
const FRAME_SLOT_COUNT = 2

function downloadFrame(service, fileName) {
  return new Promise((resolve, reject) => {
    const task = service.download(PHONE_SERVER_URL + '/v1/frame.png', {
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

async function convertFrame(service, sourcePath, targetPath) {
  const result = await service.convert({
    filePath: sourcePath,
    targetFilePath: targetPath,
    timeout: CONVERT_TIMEOUT_MS,
  })
  if (!result?.targetFilePath) throw new Error('Conversion returned no file path')
  return result.targetFilePath
}

function sendFrameToWatch(service, path, frameId) {
  return new Promise((resolve, reject) => {
    const task = service.sendFile(path, { source: FRAME_FILE_SOURCE, frameId })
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

AppSideService(
  BaseSideService({
    onInit() {
      this.frameCounter = 0
    },

    onRequest(request, reply) {
      // Leave other methods to built-in plugins.
      if (request.method !== METHOD_NEXT_FRAME) return
      this.relayOneFrame()
        .then((timings) => reply(null, timings))
        .catch((error) => {
          this.error('Frame relay failed', error)
          reply(null, { error: error?.message || String(error) })
        })
    },

    /** Phone server -> Side Service -> watch, timing each step. */
    async relayOneFrame() {
      const frameId = ++this.frameCounter
      const slot = frameId % FRAME_SLOT_COUNT
      const downloadName = 'akas-frame-' + slot + '.png'
      const convertedPath = 'data://download/akas-frame-converted-' + slot + '.png'
      const temporaryPaths = []

      try {
        const startedAt = Date.now()
        const downloadedPath = await downloadFrame(this, downloadName)
        temporaryPaths.push(downloadedPath)
        const downloadedAt = Date.now()

        const watchReadyPath = await convertFrame(this, downloadedPath, convertedPath)
        temporaryPaths.push(watchReadyPath)
        const convertedAt = Date.now()

        await sendFrameToWatch(this, watchReadyPath, frameId)
        const transferredAt = Date.now()

        return {
          frameId,
          downloadMs: downloadedAt - startedAt,
          convertMs: convertedAt - downloadedAt,
          transferMs: transferredAt - convertedAt,
        }
      } finally {
        await removeFiles(this, temporaryPaths)
      }
    },
  }),
)
