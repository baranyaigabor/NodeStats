'use client'

import { useState } from 'react'
import { LuCheck, LuCopy } from 'react-icons/lu'

const compose = `services:
  nodestats-client:
    build: https://github.com/baranyaigabor/NodeStats.git
    image: nodestats-client:local
    restart: unless-stopped
    env_file:
      - path: nodestats.env
        required: false
    environment:
      NODESTATS_NAME: Docker client
      NODESTATS_WORKLOAD: \${COMPOSE_PROJECT_NAME}/nodestats-client
    volumes:
      - nodestats-identity:/state

volumes:
  nodestats-identity: {}`

export default function ComposeSnippet() {
    const [feedback, setFeedback] = useState<'ready' | 'copied' | 'manual'>('ready')
    return (
        <div className='dl-terminal install-code'>
            <div className='dl-terminal-head'>
                <span>compose.yaml</span>
                <button
                    type='button'
                    className='dl-copy-btn'
                    onClick={async () => {
                        try {
                            await navigator.clipboard.writeText(compose)
                            setFeedback('copied')
                            window.setTimeout(() => setFeedback('ready'), 1600)
                        } catch {
                            setFeedback('manual')
                        }
                    }}
                >
                    {feedback === 'copied' ? <LuCheck aria-hidden='true' /> : <LuCopy aria-hidden='true' />}
                    <span>{feedback === 'copied' ? 'Copied' : 'Copy YAML'}</span>
                </button>
            </div>
            <pre tabIndex={0} aria-label='Docker Compose configuration'>
                <code>{compose}</code>
            </pre>
            <span role='status' className={feedback === 'manual' ? 'install-manual' : 'sr-only'}>
                {feedback === 'manual'
                    ? 'Select the YAML above and copy it manually.'
                    : feedback === 'copied'
                      ? 'YAML copied to clipboard.'
                      : ''}
            </span>
        </div>
    )
}
