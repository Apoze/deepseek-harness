/** Type-only Electron bridge declarations shared by the desktop shell and browser provider. */
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Main-issued identity of one guest reservation. */
export type DesktopBrowserLeaseId = Branded<'DesktopBrowserLeaseId'>

/** A guest's approved, process-local storage partition. */
export interface DesktopBrowserReservation {
  readonly lease: DesktopBrowserLeaseId
  readonly partition: string
}

/** Main-approved request to open an HTTP(S) page from an existing guest. */
export interface DesktopBrowserOpenRequest {
  readonly lease: DesktopBrowserLeaseId
  readonly url: string
}

/** Actions the main process can route into the owning conversation's Sidebar. */
export type DesktopBrowserAutomationCommand =
  | { readonly kind: 'open'; readonly sessionId: string; readonly url?: string; readonly request: string; readonly focus: boolean }
  | { readonly kind: 'focus' | 'close'; readonly sessionId: string; readonly request: string }
  | { readonly kind: 'preview'; readonly sessionId: string; readonly address: string }

/** Origin-scoped operations; no Electron objects or arbitrary IPC cross this interface. */
export interface DesktopBrowserBridge {
  /**
   * @param workspace - resolved storage account.
   * @param request - optional automation launch identity.
   * @returns one approved guest reservation.
   */
  acquire(workspace: string, request?: string): Promise<DesktopBrowserReservation>
  /** @param lease - the caller's reservation. @returns after its guest has been destroyed. */
  release(lease: DesktopBrowserLeaseId): Promise<void>
  /** @param lease - originating guest. @param listener - approved URL consumer. @returns unsubscribe callback. */
  onOpenRequested(lease: DesktopBrowserLeaseId, listener: (url: string) => void): () => void
  /** @param listener - applies an agent-requested Sidebar action. @returns unsubscribe callback. */
  readonly onAutomation?: (listener: (command: DesktopBrowserAutomationCommand) => void) => () => void
}
