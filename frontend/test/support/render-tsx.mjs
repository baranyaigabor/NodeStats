import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

const Fragment = Symbol('Fragment')

/**
 * Creates the element object the stubbed JSX runtime produces.
 *
 * @param {unknown} type Element type, a tag name or a component function.
 * @param {Record<string, unknown>} [props] Properties including the children.
 * @param {string} [key] Optional key.
 * @returns {{ type: unknown, props: Record<string, unknown>, key?: string }} The element.
 */
export const jsx = (type, props = {}, key) => ({ type, props, key })

/**
 * Expands every component function of an element tree so only tags remain.
 *
 * @param {any} node Element, list of elements or text.
 * @returns {any} The expanded tree.
 */
export function renderTree(node) {
    if (node == null || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map(renderTree)
    if (typeof node === 'object' && 'type' in node) {
        if (typeof node.type === 'function') return renderTree(node.type(node.props))
        const children = node.props?.children
        return {
            ...node,
            props: children !== undefined ? { ...node.props, children: renderTree(children) } : node.props,
        }
    }
    return node
}

/**
 * Collects the elements of a rendered tree that satisfy a predicate.
 *
 * @param {any} node Rendered tree.
 * @param {(element: any) => boolean} predicate Selection rule.
 * @param {any[]} [results] Accumulator.
 * @returns {any[]} The matching elements in document order.
 */
export function findElements(node, predicate, results = []) {
    if (node == null || typeof node !== 'object') return results
    if (Array.isArray(node)) {
        for (const item of node) findElements(item, predicate, results)
        return results
    }
    if (predicate(node)) results.push(node)
    if (node.props?.children !== undefined) findElements(node.props.children, predicate, results)
    return results
}

/**
 * Joins the text of a rendered tree.
 *
 * @param {any} node Rendered tree.
 * @returns {string} The visible text.
 */
export function textContent(node) {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textContent).join('')
    return node.props?.children !== undefined ? textContent(node.props.children) : ''
}

/**
 * Builds a module whose every export is a component that renders as a tag named after the export.
 *
 * @param {string} prefix Prefix of the generated tag names.
 * @returns {Record<string, unknown>} The stub module.
 */
export function namedModule(prefix) {
    return new Proxy(
        { __esModule: true },
        {
            get(target, prop) {
                if (prop in target) return target[prop]
                const Component = (props) => jsx(`${prefix}.${String(prop)}`, props)
                Component.displayName = `${prefix}.${String(prop)}`
                return Component
            },
        },
    )
}

/**
 * Compiles a TSX module of the frontend and runs it with mocked dependencies and the stubbed JSX runtime.
 *
 * @param {URL} url Location of the module.
 * @param {Record<string, unknown>} dependencies Modules the source may import, by specifier.
 * @param {Record<string, unknown>} [globals] Extra globals visible to the module.
 * @returns {Record<string, any>} The exports of the module.
 */
export function loadTsx(url, dependencies, globals = {}) {
    const { outputText } = ts.transpileModule(readFileSync(url, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    })
    const exports = {}
    vm.runInNewContext(outputText, {
        exports,
        Date,
        ...globals,
        require: (specifier) => {
            if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment }
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}
