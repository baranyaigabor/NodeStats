import { mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { serveStatic } from '../static-server.mjs'
import { PORTS, statePath } from './config.mjs'

/**
 * Serves the signed update feed directory on the loopback interface.
 * Agents only accept plain HTTP update origins on loopback, so every host reaches this server through a forwarded port.
 *
 * @returns {Promise<import('node:http').Server>} The listening server.
 */
export function startFeedServer() {
    mkdirSync(statePath('feed'), { recursive: true })
    return serveStatic(statePath('feed'), PORTS.feed)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await startFeedServer()
