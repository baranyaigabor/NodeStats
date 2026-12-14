import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import * as shared from '@fullstack-starter/shared'
import ts from 'typescript'

const nodeRequire = createRequire(import.meta.url)
const SOURCE_SUFFIXES = ['.ts', '.tsx', '/index.ts', '/index.tsx']
const ALIAS_PREFIX = '@/'
const SOURCE_ROOT = fileURLToPath(new URL('../src/', import.meta.url))

function resolveSource(base, specifier) {
    const target = specifier.startsWith(ALIAS_PREFIX)
        ? resolve(SOURCE_ROOT, specifier.slice(ALIAS_PREFIX.length))
        : resolve(dirname(base), specifier)
    const match = SOURCE_SUFFIXES.map((suffix) => target + suffix).find((candidate) => existsSync(candidate))
    if (!match) throw new Error(`Cannot resolve ${specifier} from ${base}`)
    return match
}

function isSourceSpecifier(specifier) {
    return specifier.startsWith('.') || specifier.startsWith(ALIAS_PREFIX)
}

/**
 * Loads a TypeScript source module together with the source modules it imports at runtime. Node strips types
 * natively but cannot follow extensionless relative imports, so tests that exercise real module compositions
 * transpile the graph with the TypeScript compiler. Packages are resolved with Node's own resolver, except the
 * shared workspace package, which only offers an ES module entry and is injected.
 * @param entry File URL or absolute path of the entry module.
 * @param replacements Additional replacement modules keyed by bare specifier.
 */
export function loadTsModule(entry, replacements = {}) {
    const externals = { '@fullstack-starter/shared': shared, ...replacements }
    const cache = new Map()

    function load(path) {
        const cached = cache.get(path)
        if (cached) return cached.exports
        const module = { exports: {} }
        cache.set(path, module)
        const { outputText } = ts.transpileModule(readFileSync(path, 'utf8'), {
            fileName: path,
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                jsx: ts.JsxEmit.ReactJSX,
                esModuleInterop: true,
            },
        })
        const run = vm.compileFunction(outputText, ['exports', 'require', 'module'], { filename: path })
        run(module.exports, (specifier) => requireFrom(path, specifier), module)
        return module.exports
    }

    function requireFrom(base, specifier) {
        if (specifier in externals) return externals[specifier]
        return isSourceSpecifier(specifier) ? load(resolveSource(base, specifier)) : nodeRequire(specifier)
    }

    return load(entry instanceof URL ? fileURLToPath(entry) : resolve(entry))
}
