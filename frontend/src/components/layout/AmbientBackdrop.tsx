/** Fixed telemetry grid and color orbs shared across every web and desktop screen. */
export default function AmbientBackdrop() {
    return (
        <div className='app-ambient' aria-hidden='true'>
            <div className='app-grid-bg' />
            <div className='app-orb app-orb-ember' />
            <div className='app-orb app-orb-cyan' />
            <div className='app-orb app-orb-violet' />
        </div>
    )
}
