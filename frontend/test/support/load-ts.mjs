import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

/**
 * Compiles a TypeScript module of the frontend and runs it in an isolated context with mocked dependencies.
 *
 * @param {URL} url Location of the module.
 * @param {Record<string, unknown>} dependencies Modules the source may import, by specifier.
 * @param {Record<string, unknown>} [globals] Extra globals visible to the module.
 * @returns {Record<string, any>} The exports of the module.
 */
export function loadTs(url, dependencies, globals = {}) {
    const { outputText } = ts.transpileModule(readFileSync(url, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const exports = {}
    vm.runInNewContext(outputText, {
        exports,
        AbortController,
        URL,
        URLSearchParams,
        ...globals,
        require: (specifier) => {
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

export const plain = (value) => JSON.parse(JSON.stringify(value))
