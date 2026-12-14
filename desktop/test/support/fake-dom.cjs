/**
 * Minimal DOM used to run the static quick panel scripts in Node tests.
 *
 * It implements only what the panel touches: element trees, attributes, `dataset`, bubbling events, focus and the
 * selector forms `tag`, `.class`, `#id`, `[attribute]`, `[attribute=value]`, descendant chains and comma lists.
 */

const attributeSelector = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]/

/**
 * Splits a compound selector such as `button[data-action].danger` into its conditions.
 *
 * @param {string} compound Selector without combinators.
 * @returns {Array<(element: FakeElement) => boolean>} Conditions that all have to hold.
 */
function parseCompound(compound) {
    const conditions = []
    let rest = compound
    while (rest) {
        let match
        if ((match = /^[a-z][\w-]*/i.exec(rest))) conditions.push((item) => item.tagName === match[0].toUpperCase())
        else if ((match = /^\.([\w-]+)/.exec(rest))) conditions.push((item) => item.classes().includes(match[1]))
        else if ((match = /^#([\w-]+)/.exec(rest))) conditions.push((item) => item.id === match[1])
        else if ((match = attributeSelector.exec(rest))) {
            const [, name, value] = match
            conditions.push((item) => {
                const actual = item.attribute(name)
                return value === undefined ? actual !== undefined : actual === value
            })
        } else throw new Error('Unsupported selector: ' + compound)
        rest = rest.slice(match[0].length)
    }
    return conditions
}

/**
 * @param {string} selector Selector list.
 * @returns {Array<Array<Array<(element: FakeElement) => boolean>>>} Alternatives of descendant chains.
 */
function parseSelector(selector) {
    return selector.split(',').map((alternative) =>
        alternative
            .trim()
            .split(/\s+/)
            .map((compound) => parseCompound(compound)),
    )
}

function camel(name) {
    return name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
}

class FakeText {
    constructor(text) {
        this.text = text
        this.parentNode = null
    }

    get textContent() {
        return this.text
    }
}

class FakeElement {
    constructor(tagName, document) {
        this.tagName = tagName.toUpperCase()
        this.document = document
        this.children = []
        this.parentNode = null
        this.attributes = new Map()
        this.dataset = {}
        this.style = {}
        this.listeners = new Map()
        this.className = ''
        this.id = ''
        this.hidden = false
        this.disabled = false
        this.title = ''
        this.ownText = ''
    }

    get textContent() {
        return this.ownText + this.children.map((child) => child.textContent).join('')
    }

    set textContent(value) {
        this.children = []
        this.ownText = String(value)
    }

    get lastChild() {
        return this.children.at(-1) ?? null
    }

    get firstElementChild() {
        return this.children.find((child) => child instanceof FakeElement) ?? null
    }

    classes() {
        return this.className.split(/\s+/).filter(Boolean)
    }

    attribute(name) {
        if (name.startsWith('data-')) return this.dataset[camel(name.slice(5))]
        if (name === 'class') return this.className
        if (name === 'id') return this.id || undefined
        return this.attributes.get(name)
    }

    setAttribute(name, value) {
        if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = String(value)
        else this.attributes.set(name, String(value))
    }

    getAttribute(name) {
        return this.attribute(name) ?? null
    }

    adopt(node) {
        const child = typeof node === 'string' ? new FakeText(node) : node
        child.parentNode?.children.splice(child.parentNode.children.indexOf(child), 1)
        child.parentNode = this
        return child
    }

    append(...nodes) {
        for (const node of nodes) this.children.push(this.adopt(node))
    }

    replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null
        this.children = []
        this.ownText = ''
        this.append(...nodes)
    }

    contains(node) {
        for (let current = node; current; current = current.parentNode) if (current === this) return true
        return false
    }

    matches(selector) {
        return parseSelector(selector).some((chain) => this.matchesChain(chain))
    }

    matchesChain(chain) {
        const [last, ...before] = [...chain].reverse()
        if (!last.every((condition) => condition(this))) return false
        let current = this.parentNode
        for (const compound of before) {
            while (current && !(current instanceof FakeElement && compound.every((condition) => condition(current))))
                current = current.parentNode
            if (!current) return false
            current = current.parentNode
        }
        return true
    }

    closest(selector) {
        for (let current = this; current instanceof FakeElement; current = current.parentNode)
            if (current.matches(selector)) return current
        return null
    }

    descendants() {
        return this.children.flatMap((child) => (child instanceof FakeElement ? [child, ...child.descendants()] : []))
    }

    querySelectorAll(selector) {
        return this.descendants().filter((item) => item.matches(selector))
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null
    }

    addEventListener(type, listener) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }

    dispatch(type, init = {}) {
        const event = { type, target: this, ...init }
        for (let current = this; current instanceof FakeElement; current = current.parentNode)
            for (const listener of current.listeners.get(type) ?? []) listener(event)
        return event
    }

    click() {
        if (!this.disabled) this.dispatch('click')
    }

    focus() {
        this.document.activeElement = this
    }

    getBoundingClientRect() {
        return { height: 40 }
    }
}

/**
 * Creates a document with a body, matching the subset of the DOM the panel scripts use.
 *
 * @returns {{ document: object, body: FakeElement }} The fake document and its body.
 */
function createFakeDocument() {
    const document = {
        activeElement: null,
        createElement: (tag) => new FakeElement(tag, document),
        querySelector: (selector) => document.body.querySelector(selector),
        querySelectorAll: (selector) => document.body.querySelectorAll(selector),
    }
    document.body = new FakeElement('body', document)
    document.body.classList = {
        toggle(name, force) {
            const classes = new Set(document.body.classes())
            if (force) classes.add(name)
            else classes.delete(name)
            document.body.className = [...classes].join(' ')
        },
    }
    return { document, body: document.body }
}

module.exports = { FakeElement, createFakeDocument }
