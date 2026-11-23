import { FaApple, FaWindows, FaLinux } from 'react-icons/fa'
import { LuBox, LuDownload, LuNetwork } from 'react-icons/lu'
import ComposeSnippet from './ComposeSnippet'
import './downloads.css'

export const metadata = { title: 'Downloads', alternates: { canonical: '/downloads' } }

export default function DownloadsPage() {
    return (
        <div className='downloads-wrap'>
            <header>
                <h1>Downloads</h1>
                <p>Choose where to run the NodeStats client.</p>
            </header>
            <section aria-labelledby='desktop-title'>
                <h2 id='desktop-title'>Desktop installers</h2>
                <div className='platform-list'>
                    {[
                        { name: 'macOS', Icon: FaApple },
                        { name: 'Windows', Icon: FaWindows },
                        { name: 'Linux', Icon: FaLinux },
                    ].map(({ name, Icon }) => (
                        <button key={name} type='button' disabled>
                            <Icon aria-hidden='true' />
                            <span>
                                {name}
                                <small>Coming soon</small>
                            </span>
                        </button>
                    ))}
                </div>
            </section>
            <section aria-labelledby='container-title'>
                <h2 id='container-title'>Container setup</h2>
                <p>
                    Each client reports its own container. After startup, open <strong>Connect node</strong> in your
                    workspace and enter the pairing code from its logs.
                </p>
                <div className='install-grid'>
                    <article>
                        <h3>
                            <LuBox />
                            Docker Compose
                        </h3>
                        <p>
                            Save this as <code>compose.yaml</code> in the NodeStats repository root. It connects to
                            NodeStats on your Mac through Docker Desktop.
                        </p>
                        <ComposeSnippet />
                        <p>Start the service and read its pairing code:</p>
                        <pre tabIndex={0}>
                            <code>
                                {
                                    'docker compose up -d --build nodestats-client\ndocker compose logs -f nodestats-client'
                                }
                            </code>
                        </pre>
                    </article>
                    <article>
                        <h3>
                            <LuNetwork />
                            Kubernetes
                        </h3>
                        <p>
                            Run one client in your local Docker Desktop cluster. Its persistent volume keeps the node
                            paired across pod restarts.
                        </p>
                        <a
                            className='install-download'
                            href='/downloads/nodestats-kubernetes.yaml'
                            download='nodestats-kubernetes.yaml'
                        >
                            <LuDownload />
                            Download manifest
                        </a>
                        <p>Build the image from the repository root and make it available to your cluster:</p>
                        <pre tabIndex={0}>
                            <code>docker build -t nodestats-client:local client</code>
                        </pre>
                        <p>From the folder containing the downloaded manifest, run:</p>
                        <pre tabIndex={0}>
                            <code>
                                {
                                    'kubectl apply -f nodestats-kubernetes.yaml\nkubectl logs -f deployment/nodestats-client'
                                }
                            </code>
                        </pre>
                    </article>
                </div>
            </section>
        </div>
    )
}
