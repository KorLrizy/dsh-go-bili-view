// Only pixels enter this worker. No network, filesystem input paths or QR actions.
import { parentPort, workerData } from 'node:worker_threads'
import jsQR from 'jsqr'
const { pixels, width, height } = workerData
const qr = jsQR(pixels, width, height, { inversionAttempts: 'dontInvert' })
parentPort.postMessage(qr?.data ?? '')
