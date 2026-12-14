import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as shared from '@fullstack-starter/shared'

function loadModule(relativePath) {
    const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const exports = {}
    vm.runInNewContext(
        outputText,
        {
            exports,
            URL,
            Error,
            Date,
            Number,
            Math,
            String,
            require: (specifier) => {
                if (specifier === '@fullstack-starter/shared') return shared
                throw new Error(`Unexpected dependency: ${specifier}`)
            },
        },
        { filename: relativePath },
    )
    return exports
}

const install = loadModule('../src/app/(main)/downloads/install-command.ts')
const countdown = loadModule('../src/app/(main)/downloads/enrollment-countdown.ts')

const TOKEN = 'nsenr_' + 'A'.repeat(43)
const SERVER = 'https://nodestats.example'
const HOSTILE_VALUES = [
    "it's",
    "'; touch pwned; '",
    '$(touch pwned)',
    '`touch pwned`',
    '"; touch pwned; "',
    '${IFS}touch${IFS}pwned',
    '\\',
    "\\'",
    '--force --token=evil',
    '-n',
    'a b  c',
    'unicode \u2018 \u2019 \u201A \u201B \u00E9 \u{1F600}',
    '*',
    '!history',
    '~',
    '&& rm -rf /',
    '| cat',
    '> pwned',
]

function runShell(script, cwd) {
    return execFileSync('sh', ['-c', script], { cwd, encoding: 'utf8' })
}

function shellArguments(line, cwd) {
    return runShell(line, cwd)
        .split('\n')
        .filter((entry) => entry.startsWith('<') && entry.endsWith('>'))
        .map((entry) => entry.slice(1, -1))
}

function inTemporaryDirectory(body) {
    const directory = mkdtempSync(join(tmpdir(), 'enroll-quote-'))
    try {
        return body(directory)
    } finally {
        rmSync(directory, { recursive: true, force: true })
    }
}

test('quotePosix hands every hostile value to the shell as one inert word', () => {
    inTemporaryDirectory((directory) => {
        for (const value of HOSTILE_VALUES) {
            const printed = runShell(`printf '<%s>' ${install.quotePosix(value)}`, directory)
            assert.equal(printed, `<${value}>`, value)
        }
        assert.equal(existsSync(join(directory, 'pwned')), false)
    })
})

test('quotePosix escapes the apostrophe by closing, escaping and reopening the string', () => {
    assert.equal(install.quotePosix("it's"), `'it'\\''s'`)
    assert.equal(install.quotePosix(''), "''")
})

test('quotePowerShell doubles the ASCII apostrophe and every typographic single quote', () => {
    assert.equal(install.quotePowerShell("it's"), "'it''s'")
    assert.equal(
        install.quotePowerShell('\u2018\u2019\u201A\u201B'),
        "'\u2018\u2018\u2019\u2019\u201A\u201A\u201B\u201B'",
    )
    assert.equal(install.quotePowerShell('$(Get-Process); `n "x"'), `'$(Get-Process); \`n "x"'`)
    for (const value of HOSTILE_VALUES) {
        const quoted = install.quotePowerShell(value)
        const inner = quoted.slice(1, -1)
        assert.equal(quoted[0], "'")
        assert.equal(quoted.at(-1), "'")
        assert.equal(/(?<!')'(?!')/.test(inner.replace(/''/g, '')), false, value)
        assert.equal(inner.replace(/(['\u2018\u2019\u201A\u201B])\1/g, '$1'), value, value)
    }
})

test('both quoters refuse text that would change a terminal session', () => {
    for (const value of [
        'a\nb',
        'a\rb',
        'a\u0000b',
        'a\u001Bb',
        'a\tb',
        'a\u2028b',
        'a\u202Eb',
        'a\u2066b',
        'a\u0085b',
    ]) {
        assert.throws(() => install.quotePosix(value), install.InstallCommandError, JSON.stringify(value))
        assert.throws(() => install.quotePowerShell(value), install.InstallCommandError, JSON.stringify(value))
    }
})

test('the POSIX install line passes the token, server and label as separate literal arguments', () => {
    inTemporaryDirectory((directory) => {
        for (const label of HOSTILE_VALUES) {
            const [line] = install.enrollmentLines({
                shell: 'posix',
                binary: "printf '<%s>\\n'",
                server: SERVER,
                token: TOKEN,
                label,
            })
            const received = shellArguments(line, directory)
            assert.deepEqual(
                received,
                ['enroll', `--token=${TOKEN}`, `--server=${SERVER}`, `--name=${label}`, 'setup'],
                label,
            )
        }
        assert.equal(existsSync(join(directory, 'pwned')), false)
    })
})

test('a hostile server address stays one inert argument', () => {
    inTemporaryDirectory((directory) => {
        for (const path of ["/'; touch pwned; '", '/$(touch pwned)', '/`touch pwned`', "/a'b"]) {
            const server = `https://nodestats.example${path}`
            const [line] = install.enrollmentLines({ shell: 'posix', binary: "printf '<%s>\\n'", server, token: TOKEN })
            assert.deepEqual(shellArguments(line, directory), [
                'enroll',
                `--token=${TOKEN}`,
                `--server=${server}`,
                'setup',
            ])
        }
        assert.equal(existsSync(join(directory, 'pwned')), false)
    })
})

test('the POSIX line leaves the label out when none is given and chains setup only after a successful enroll', () => {
    const [line] = install.enrollmentLines({ shell: 'posix', binary: 'nodestats', server: SERVER, token: TOKEN })
    assert.equal(line, `nodestats enroll --token='${TOKEN}' --server='${SERVER}' && nodestats setup`)
})

test('the PowerShell lines quote the token and server and pass the label through an environment variable', () => {
    const lines = install.enrollmentLines({
        shell: 'powershell',
        binary: '.\\nodestats-agent.exe',
        server: SERVER,
        token: TOKEN,
        label: 'Gabor\u2019s "build" box',
    })
    assert.deepEqual(Array.from(lines), [
        '$env:NODESTATS_NAME = \'Gabor\u2019\u2019s "build" box\'',
        `.\\nodestats-agent.exe enroll --token '${TOKEN}' --server '${SERVER}'`,
        'if ($?) { .\\nodestats-agent.exe setup }',
        'Remove-Item Env:NODESTATS_NAME',
    ])
    assert.deepEqual(
        Array.from(install.enrollmentLines({ shell: 'powershell', binary: '.\\a.exe', server: SERVER, token: TOKEN })),
        [`.\\a.exe enroll --token '${TOKEN}' --server '${SERVER}'`, 'if ($?) { .\\a.exe setup }'],
    )
})

test('values that cannot be quoted safely are rejected instead of emitted', () => {
    const base = { shell: 'posix', binary: 'nodestats', server: SERVER, token: TOKEN }
    assert.throws(() => install.enrollmentLines({ ...base, token: 'nsenr_short' }), install.InstallCommandError)
    assert.throws(() => install.enrollmentLines({ ...base, token: `${TOKEN}'; id; '` }), install.InstallCommandError)
    assert.throws(
        () => install.enrollmentLines({ ...base, token: 'ns_' + 'a'.repeat(64) }),
        install.InstallCommandError,
    )
    assert.throws(
        () => install.enrollmentLines({ ...base, server: 'javascript:alert(1)' }),
        install.InstallCommandError,
    )
    assert.throws(
        () => install.enrollmentLines({ ...base, server: 'ftp://nodestats.example' }),
        install.InstallCommandError,
    )
    assert.throws(() => install.enrollmentLines({ ...base, server: 'not a url' }), install.InstallCommandError)
    assert.throws(() => install.enrollmentLines({ ...base, label: 'two\nlines' }), install.InstallCommandError)
    assert.throws(
        () => install.enrollmentLines({ ...base, shell: 'powershell', server: 'https://a.example/"x' }),
        install.InstallCommandError,
    )
    assert.throws(() => install.enrollmentLines({ ...base, shell: 'cmd' }), install.InstallCommandError)
})

test('the compose environment file is written privately with exactly the two variables', () => {
    inTemporaryDirectory((directory) => {
        const [line] = install.composeEnvFileLines(SERVER, TOKEN)
        runShell(line, directory)
        const file = join(directory, 'nodestats.env')
        assert.equal(readFileSync(file, 'utf8'), `NODESTATS_SERVER=${SERVER}\nNODESTATS_ENROLL_TOKEN=${TOKEN}\n`)
        assert.equal(statSync(file).mode & 0o077, 0)
    })
    for (const server of [
        'https://a.example/$(id)',
        "https://a.example/'x",
        'https://a.example/path',
        'https://a b.example',
    ]) {
        assert.throws(() => install.composeEnvFileLines(server, TOKEN), install.InstallCommandError, server)
    }
    assert.throws(() => install.composeEnvFileLines(SERVER, 'nsenr_x'), install.InstallCommandError)
})

test('the Kubernetes commands keep the token out of the chart values', () => {
    inTemporaryDirectory((directory) => {
        const lines = install.kubernetesLines(SERVER, TOKEN)
        const script = `kubectl() { printf 'kubectl'; printf '<%s>' "$@"; printf '\\n'; }\nhelm() { printf 'helm'; printf '<%s>' "$@"; printf '\\n'; }\n${lines.join('\n')}`
        assert.deepEqual(runShell(script, directory).trim().split('\n'), [
            `kubectl<create><secret><generic><nodestats-enrollment><--from-literal=token=${TOKEN}>`,
            'helm<install><nodestats-client><./deploy/helm/nodestats-agent><--set><server=https://nodestats.example><--set><enrollment.existingSecret=nodestats-enrollment>',
        ])
    })
    assert.equal(install.kubernetesLines(SERVER, TOKEN)[1].includes(TOKEN), false)
    assert.throws(() => install.kubernetesLines('https://a.example/,x', TOKEN), install.InstallCommandError)
})

test('resolveServerOrigin follows the configured API base', () => {
    assert.equal(install.resolveServerOrigin(undefined, 'https://nodestats.example'), 'https://nodestats.example')
    assert.equal(install.resolveServerOrigin('/api', 'https://nodestats.example'), 'https://nodestats.example')
    assert.equal(
        install.resolveServerOrigin('https://api.example.com/api', 'https://nodestats.example'),
        'https://api.example.com',
    )
    assert.equal(
        install.resolveServerOrigin('http://localhost:8081/api', 'http://localhost:3000'),
        'http://localhost:8081',
    )
    assert.throws(
        () => install.resolveServerOrigin('ftp://api.example.com', 'https://nodestats.example'),
        install.InstallCommandError,
    )
})

test('the countdown rounds up and never goes negative', () => {
    assert.equal(countdown.formatCountdown(15 * 60 * 1000), '15:00')
    assert.equal(countdown.formatCountdown(59_001), '1:00')
    assert.equal(countdown.formatCountdown(1), '0:01')
    assert.equal(countdown.formatCountdown(0), '0:00')
    assert.equal(countdown.formatCountdown(-5000), '0:00')
    const now = Date.parse('2026-12-14T10:00:00Z')
    assert.equal(countdown.remainingMilliseconds('2026-12-14T10:15:00Z', now), 15 * 60 * 1000)
    assert.equal(countdown.remainingMilliseconds('2026-12-14T09:59:00Z', now), 0)
    assert.equal(countdown.remainingMilliseconds('not a date', now), 0)
})
