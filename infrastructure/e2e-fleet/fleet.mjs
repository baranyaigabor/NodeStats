import { parseArgs } from 'node:util'
import { AGENT_TARGETS, agentBinaryPath, buildAgent, crateVersion } from './agent-build.mjs'
import { createAccount, deleteAccount } from './account.mjs'
import { stackDown, stackUp } from './stack.mjs'
import { workloadsDown, workloadsUp } from './workloads.mjs'
import {
    MEMBERS,
    agentRunning,
    closeTunnel,
    deployAgent,
    openTunnel,
    removeAgent,
    waitForTunnel,
    startAgent,
    stopAgent,
} from './agents.mjs'

const USAGE = `Usage: node infrastructure/e2e-fleet/fleet.mjs <command> [options]

Commands:
  build [--platform P]... [--version X.Y.Z]   Build the agent for the given platforms (default: all)
  up                                          Start Postgres, Redis, backend, frontend, proxy and helper servers
  account                                     Create the throw-away account and print its email
  agents start [member]...                    Deploy, enroll with the stored install command and start the agents
  agents stop [member]...                     Stop the agents (members: mac, debian, windows, ubuntu)
  agents status                               Show which agents run
  agents remove [member]...                   Stop the agents and delete everything the bed put on their hosts
  workloads up|down [service]...              Start or remove the labeled Docker workloads (cache, web, api, leak)
  restart                                     Stop and start the stack again (rebuilds); agents, workloads and data stay
  down [--purge]                              Stop everything; --purge also deletes the state directory
`

const COMMANDS = {
    build({ values }) {
        const platforms = values.platform?.length ? values.platform : Object.keys(AGENT_TARGETS)
        for (const platform of platforms) {
            const binary = buildAgent(platform, values.version)
            process.stdout.write(`${platform}: ${binary}\n`)
        }
    },
    async up() {
        await stackUp()
        process.stdout.write('The bed is up\n')
    },
    async restart() {
        await stackDown()
        await stackUp()
        process.stdout.write('The bed is up\n')
    },
    async account() {
        const { email } = await createAccount()
        process.stdout.write(`${email}\n`)
    },
    async down({ values }) {
        if (values.purge) deleteAccount()
        workloadsDown()
        await stackDown({ purge: values.purge })
    },
    async agents({ values, positionals }) {
        const [action, ...named] = positionals
        const members = named.length ? named : MEMBERS
        const remote = (member) => member !== 'mac'
        if (action === 'start') {
            for (const member of members) {
                if (agentRunning(member)) {
                    if (remote(member)) {
                        openTunnel(member)
                        await waitForTunnel(member)
                    }
                    process.stdout.write(`${member}: already running (run "agents stop ${member}" to deploy again)\n`)
                    continue
                }
                deployAgent(member, values.version)
                if (remote(member)) {
                    openTunnel(member)
                    await waitForTunnel(member)
                }
                startAgent(member)
                process.stdout.write(`${member}: started\n`)
            }
        } else if (action === 'stop') {
            for (const member of members) {
                await stopAgent(member)
                process.stdout.write(`${member}: stopped\n`)
            }
        } else if (action === 'remove') {
            for (const member of members) {
                await removeAgent(member)
                if (remote(member)) await closeTunnel(member)
                process.stdout.write(`${member}: removed\n`)
            }
        } else if (action === 'status') {
            for (const member of MEMBERS)
                process.stdout.write(`${member}: ${agentRunning(member) ? 'running' : 'stopped'}\n`)
        } else {
            throw new Error('Use agents start|stop|status|remove')
        }
    },
    workloads({ positionals }) {
        const [action, ...services] = positionals
        if (action === 'up') workloadsUp(services.length ? services : undefined)
        else if (action === 'down') workloadsDown()
        else throw new Error('Use workloads up|down')
    },
    paths({ values }) {
        const version = values.version ?? crateVersion()
        for (const platform of Object.keys(AGENT_TARGETS))
            process.stdout.write(`${agentBinaryPath(platform, version)}\n`)
    },
}

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            platform: { type: 'string', multiple: true },
            version: { type: 'string' },
            purge: { type: 'boolean', default: false },
        },
    })
    const command = COMMANDS[positionals[0]]
    if (!command) {
        process.stderr.write(USAGE)
        process.exitCode = 2
        return
    }
    await command({ values, positionals: positionals.slice(1) })
}

await main()
