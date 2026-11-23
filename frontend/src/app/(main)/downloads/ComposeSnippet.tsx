'use client'

import { useState } from 'react'
import { LuCheck, LuCopy } from 'react-icons/lu'

const compose = `services:
  nodestats-client:
    build: ./client
    image: nodestats-client:local
    environment:
      NODESTATS_SERVER: http://host.docker.internal:8081
      NODESTATS_NAME: Docker client
      NODESTATS_WORKLOAD: \${COMPOSE_PROJECT_NAME}/nodestats-client
    volumes:
      - nodestats-identity:/state

volumes:
  nodestats-identity: {}`

export default function ComposeSnippet() {
    const [feedback, setFeedback] = useState<'ready' | 'copied' | 'manual'>('ready')
    return (
        <div className='install-code'>
            <div className='install-file'>
                <span>compose.yaml</span>
                <button
                    type='button'
                    onClick={async () => {
                        try {
                            await navigator.clipboard.writeText(compose)
                            setFeedback('copied')
                        } catch {
                            setFeedback('manual')
                        }
                    }}
                >
                    {feedback === 'copied' ? <LuCheck /> : <LuCopy />} {feedback === 'copied' ? 'Copied' : 'Copy YAML'}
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
