const FINAL_TRANSFER_STATES = ['transferred', 'error', 'canceled']

/**
 * Calls `onFinished(error)` once, when a file transfer task (sent or received)
 * reaches a final state. `error` is null on success.
 * Returns a function that detaches the listener early.
 */
export function whenTransferFinished(task, onFinished) {
  let isListening = true

  function detach() {
    if (!isListening) return
    isListening = false
    task.off('change', handleChange)
  }

  function handleChange(event) {
    const state = event?.data?.readyState ?? task.readyState
    if (!isListening || !FINAL_TRANSFER_STATES.includes(state)) return
    detach()
    onFinished(state === 'transferred' ? null : new Error(task.errMsg || 'File transfer ' + state))
  }

  task.on('change', handleChange)
  // The transfer may already be finished before the listener was attached.
  handleChange()
  return detach
}
