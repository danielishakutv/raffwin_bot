/** Shown when a screen's code cannot be downloaded and the one automatic reload has been used */
export function ScreenUnavailable() {
  return (
    <div role="alert" className="mx-auto flex min-h-[50dvh] max-w-[420px] flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="font-display text-lg font-bold text-cloud">This screen could not load</p>
      <p className="text-[14px] text-mist">Check your connection, then try again.</p>
      <button type="button" className="tap rounded-field bg-brand px-5 font-display font-bold text-white" onClick={() => window.location.reload()}>
        Try again
      </button>
    </div>
  )
}

/** Shown for the moment between "a new version is ready" and the reload */
export function Reloading() {
  return <div role="status" className="min-h-[50dvh]" aria-label="Loading the new version" />
}
