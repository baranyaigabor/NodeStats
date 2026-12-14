import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const Fragment = Symbol('Fragment')

function jsx(type, props = {}, key) {
    return { type, props, key }
}

function renderTree(node) {
    if (node == null || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map(renderTree)
    if (typeof node === 'object' && 'type' in node) {
        if (typeof node.type === 'function') return renderTree(node.type(node.props))
        return {
            ...node,
            props:
                node.props?.children !== undefined
                    ? { ...node.props, children: renderTree(node.props.children) }
                    : node.props,
        }
    }
    return node
}

function findElements(node, predicate, results = []) {
    if (node == null || typeof node !== 'object') return results
    if (Array.isArray(node)) {
        for (const item of node) findElements(item, predicate, results)
        return results
    }
    if (predicate(node)) results.push(node)
    if (node.props?.children !== undefined) findElements(node.props.children, predicate, results)
    return results
}

function textContent(node) {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textContent).join('')
    if (typeof node === 'object' && node.props?.children !== undefined) return textContent(node.props.children)
    return ''
}

function compileModule(relativePath, dependencies, extraGlobals = {}) {
    const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
        },
    })
    const exports = {}
    const jsxRuntime = { jsx, jsxs: jsx, Fragment }
    vm.runInNewContext(outputText, {
        exports,
        URL,
        URLSearchParams,
        DOMException,
        AbortSignal,
        setTimeout,
        clearTimeout,
        ...extraGlobals,
        require: (specifier) => {
            if (specifier === 'react/jsx-runtime') return jsxRuntime
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

function makeLuIcons() {
    return new Proxy(
        {},
        {
            get: (_, prop) => (props) => jsx(`Lu.${String(prop)}`, props),
        },
    )
}

function renderAuthForm(
    relativePath,
    { isDesktop, isNative, publicConfig = null, nativePlatform = {}, legacySiteKey = 'legacy-site-key', search = '' },
) {
    const reactStub = {
        useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
        useRef: (current) => ({ current }),
        useEffect() {},
        useCallback: (fn) => fn,
    }
    const Form = compileModule(relativePath, {
        'next/link': ({ href, children, ...props }) => jsx('a', { href, ...props, children }),
        'next/navigation': {
            useRouter: () => ({ replace() {}, push() {} }),
            useSearchParams: () => new URLSearchParams(search),
        },
        react: reactStub,
        'react-icons/lu': makeLuIcons(),
        '@/components/auth/BrowserAuthButton': (props) => jsx('BrowserAuthButton', props),
        '@/components/auth/SocialAuthButtons': (props) => jsx('SocialAuthButtons', props),
        '@/components/Turnstile': {
            __esModule: true,
            default: (props) => jsx('Turnstile', props),
            turnstileSiteKey: (config) => config?.captcha?.siteKey ?? legacySiteKey,
        },
        '@/components/ui/button': { Button: (props) => jsx('button', props) },
        '@/components/ui/card': {
            Card: (props) => jsx('Card', props),
            CardContent: (props) => jsx('CardContent', props),
            CardDescription: (props) => jsx('CardDescription', props),
            CardHeader: (props) => jsx('CardHeader', props),
        },
        '@/components/ui/input': { Input: (props) => jsx('input', props) },
        '@/lib/api/auth': { requestPasswordReset: async () => ({}) },
        '@/lib/api/errors': { apiErrorMessage: (_, fallback) => fallback },
        '@/lib/auth-client': {
            authClient: {
                signIn: { email: async () => ({}) },
                signUp: { email: async () => ({}) },
                twoFactor: { sendOtp: async () => ({}), verifyOtp: async () => ({}) },
            },
        },
        '@/lib/auth-redirect': { authPagePath: (page) => `/${page}`, postAuthPath: () => '/' },
        '@/lib/native/auth': {
            openAccount: async () => {},
            prepareNativePasswordReset: async () => ({ browserUrl: 'https://example.test' }),
        },
        '@/lib/native/platform': {
            isDesktop,
            isNative,
            requireNativePlatform: () => nativePlatform,
            setSessionToken: async () => {},
        },
        '@/lib/public-config': {
            fetchPublicConfig: async () => publicConfig,
            usePublicConfig: () => publicConfig,
        },
        '@/lib/use-session': { useSession: () => ({ refetch: async () => {} }) },
    }).default

    return renderTree(Form({}))
}

test('Desktop LoginForm matches Web layout with SocialAuthButtons, inline Turnstile, and no BrowserAuthButton', () => {
    const tree = renderAuthForm('../src/components/auth/LoginForm.tsx', {
        isDesktop: true,
        isNative: true,
    })
    assert.equal(findElements(tree, (el) => el.type === 'SocialAuthButtons').length, 1)
    assert.equal(findElements(tree, (el) => el.type === 'Turnstile').length, 1)
    assert.equal(findElements(tree, (el) => el.type === 'BrowserAuthButton').length, 0)
    assert.equal(findElements(tree, (el) => el.type === 'input' && el.props?.type === 'email').length, 1)
    assert.equal(findElements(tree, (el) => el.type === 'input' && el.props?.type === 'password').length, 1)
})

test('Desktop password sign-in runs the hosted security check when the captcha site key is unavailable', async () => {
    const calls = []
    const tree = renderAuthForm('../src/components/auth/LoginForm.tsx', {
        isDesktop: true,
        isNative: true,
        publicConfig: { captcha: { enabled: true } },
        legacySiteKey: '',
        nativePlatform: {
            emailSignIn: async (action) => calls.push(action),
            verifySecurityCheck: async () => calls.push('hosted-captcha'),
        },
    })
    const [passwordForm] = findElements(tree, (el) => el.type === 'form')
    await passwordForm.props.onSubmit({ preventDefault() {} })
    assert.deepEqual(calls, ['hosted-captcha', 'start', 'send'])
})

test('Desktop OAuth opens only the native API and returns to the local email-code prompt', async () => {
    const flow = 'a'.repeat(64)
    const opened = []
    const requests = []
    const polls = []
    let browserUrl = 'https://nodestats.hu/login'
    const { beginDesktopOAuth } = compileModule(
        '../src/lib/native/auth.ts',
        {
            '../auth-redirect': { connectNodePath: '/?connect=1', postAuthPath: () => '/?connect=1' },
            '../api/api-helper': { parseApiResponse: (value) => value },
            '../api/url': { apiUrl: (path) => `https://api.nodestats.hu/api${path}` },
            '../api/generated/client': {
                startNativeAuth: async (request) => {
                    requests.push(request)
                    return { flow, browserUrl, expiresIn: 300 }
                },
            },
            '../constants': { siteUrl: 'https://nodestats.hu' },
            '@fullstack-starter/shared': {},
            './platform': {
                requireNativePlatform: () => ({
                    openExternal: async (url) => opened.push(url),
                    emailSignIn: async (...args) => {
                        polls.push(args)
                        return { status: 'ready' }
                    },
                }),
            },
        },
        {
            process: { env: { NEXT_PUBLIC_APP_URL: 'https://nodestats.hu' } },
            crypto,
            btoa,
            TextEncoder,
        },
    )

    const signal = new AbortController().signal
    await assert.rejects(async () => beginDesktopOAuth('google', signal, () => {}), /Invalid browser sign-in address/)
    assert.equal(opened.length, 0)
    browserUrl = `https://api.nodestats.hu/api/native-auth/oauth/${flow}`
    const path = await beginDesktopOAuth('google', signal, () => {})
    assert.equal(path, '/login?oauthCode=1&redirectTo=%2F%3Fconnect%3D1')
    assert.deepEqual(opened, [browserUrl])
    assert.equal(requests[1].provider, 'google')
    const [[action, proof]] = polls
    assert.equal(action, 'oauth')
    assert.equal(proof.flow, flow)
    assert.equal(proof.state, requests[1].state)
    assert.match(proof.verifier, /^[A-Za-z0-9_-]{43}$/)
})

test('Desktop RegisterForm uses inline Web form while non-desktop native keeps BrowserAuthButton', () => {
    const desktopTree = renderAuthForm('../src/components/auth/RegisterForm.tsx', {
        isDesktop: true,
        isNative: true,
    })
    assert.equal(findElements(desktopTree, (el) => el.type === 'SocialAuthButtons').length, 1)
    assert.equal(findElements(desktopTree, (el) => el.type === 'Turnstile').length, 1)
    assert.equal(findElements(desktopTree, (el) => el.type === 'BrowserAuthButton').length, 0)
    assert.equal(findElements(desktopTree, (el) => el.type === 'input' && el.props?.autoComplete === 'name').length, 1)

    const nativeTree = renderAuthForm('../src/components/auth/RegisterForm.tsx', {
        isDesktop: false,
        isNative: true,
    })
    assert.equal(findElements(nativeTree, (el) => el.type === 'BrowserAuthButton').length, 1)
    assert.equal(findElements(nativeTree, (el) => el.type === 'SocialAuthButtons').length, 0)
})

test('Desktop ForgotPasswordForm uses inline Web form while non-desktop native keeps browser recovery', () => {
    const desktopTree = renderAuthForm('../src/components/auth/ForgotPasswordForm.tsx', {
        isDesktop: true,
        isNative: true,
        publicConfig: { features: { passwordReset: true } },
    })
    assert.equal(findElements(desktopTree, (el) => el.type === 'Turnstile').length, 1)
    assert.equal(findElements(desktopTree, (el) => el.type === 'input' && el.props?.type === 'email').length, 1)
    assert.equal(
        findElements(desktopTree, (el) => el.type === 'button' && textContent(el).includes('Send reset link')).length,
        1,
    )

    const nativeTree = renderAuthForm('../src/components/auth/ForgotPasswordForm.tsx', {
        isDesktop: false,
        isNative: true,
    })
    assert.equal(
        findElements(nativeTree, (el) => el.type === 'button' && textContent(el).includes('Request reset link')).length,
        1,
    )
    assert.equal(findElements(nativeTree, (el) => el.type === 'Turnstile').length, 0)
})

test('fetchPublicConfig dedupes concurrent calls, recovers after failure, and caches resolved config', async () => {
    let calls = 0
    let shouldFail = true
    const expected = {
        socialProviders: ['github'],
        captcha: { enabled: true, expoReturnUrls: [] },
        features: { search: false, uploads: false, passwordReset: true, payments: false },
        native: { enabled: true, scheme: 'nodestats' },
    }
    const publicConfigModule = compileModule('../src/lib/public-config.ts', {
        react: { useEffect() {}, useState: (init) => [typeof init === 'function' ? init() : init, () => {}] },
        '@fullstack-starter/shared': { PublicConfigSchema: { parse: (v) => v } },
        '@/lib/api/api-helper': { parseApiResponse: (value) => value },
        '@/lib/api/generated/client': {
            getPublicConfig: async () => {
                calls += 1
                if (shouldFail) throw new Error('Tunnel temporarily unavailable')
                return expected
            },
        },
    })

    publicConfigModule.resetPublicConfigCache()
    await assert.rejects(() => publicConfigModule.fetchPublicConfig(), /Tunnel temporarily unavailable/)
    assert.equal(calls, 1)

    shouldFail = false
    const [first, second] = await Promise.all([
        publicConfigModule.fetchPublicConfig(),
        publicConfigModule.fetchPublicConfig(),
    ])
    assert.deepEqual(first, expected)
    assert.deepEqual(second, expected)
    assert.equal(calls, 2)

    const third = await publicConfigModule.fetchPublicConfig()
    assert.deepEqual(third, expected)
    assert.equal(calls, 2)
})

test('Turnstile uses the runtime public key and respects a server that disables the challenge', () => {
    const { turnstileSiteKey } = compileModule(
        '../src/components/Turnstile.tsx',
        {
            'next/script': () => null,
            react: {},
            '@/lib/api/url': {},
            '@/lib/native/platform': { isDesktop: false },
        },
        { process: { env: { NEXT_PUBLIC_TURNSTILE_SITE_KEY: 'older-build-key' } } },
    )

    assert.equal(turnstileSiteKey({ captcha: { enabled: true, siteKey: 'runtime-key' } }), 'runtime-key')
    assert.equal(turnstileSiteKey({ captcha: { enabled: true } }), 'older-build-key')
    assert.equal(turnstileSiteKey({ captcha: { enabled: false } }), undefined)
})
