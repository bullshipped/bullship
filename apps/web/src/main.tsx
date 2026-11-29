import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { AuthGate } from './auth.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import './tokens.css'
import './looks/geist.css'
import './styles.css'

// Whether the last input was the pointer or the keyboard: menus opened from the keyboard skip their animation (styles.css).
const lastInput = (input: string) => () => {
  if (document.documentElement.dataset.input !== input) document.documentElement.dataset.input = input
}
addEventListener('pointerdown', lastInput('pointer'), { capture: true, passive: true })
addEventListener('keydown', lastInput('keyboard'), { capture: true, passive: true })

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <AuthGate>
        <App />
      </AuthGate>
    </ErrorBoundary>
  </StrictMode>
)
