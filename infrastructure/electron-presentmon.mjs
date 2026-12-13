import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const version = '2.6.1'
const files = [
    {
        name: 'PresentMon.exe',
        url: `https://github.com/GameTechDev/PresentMon/releases/download/v${version}/PresentMon-${version}-x64.exe`,
        sha256: '809c339627136cb618b1c702a330045614d90bed42a9a4c74f0d817d8142845a',
    },
    {
        name: 'PresentMon-LICENSE.txt',
        url: `https://raw.githubusercontent.com/GameTechDev/PresentMon/v${version}/LICENSE.txt`,
        sha256: '4c949341b1893c8c6ad82f7fb4eedf622cd1fd9c22a9af8f19b2dac19d1947b6',
    },
]

const checksum = (data) => createHash('sha256').update(data).digest('hex')

export async function stagePresentMon(directory) {
    const temporary = await mkdtemp(join(directory, 'presentmon-'))
    try {
        for (const { name, url, sha256 } of files) {
            const destination = join(directory, name)
            const cached = await readFile(destination).catch((error) => {
                if (error.code === 'ENOENT') return undefined
                throw error
            })
            if (cached && checksum(cached) === sha256) continue

            const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
            if (!response.ok) throw new Error(`PresentMon download failed for ${name} (HTTP ${response.status})`)
            const data = Buffer.from(await response.arrayBuffer())
            if (checksum(data) !== sha256) throw new Error(`PresentMon checksum mismatch for ${name}`)
            const staged = join(temporary, name)
            await writeFile(staged, data)
            await rename(staged, destination)
        }
    } finally {
        await rm(temporary, { recursive: true, force: true })
    }
}
