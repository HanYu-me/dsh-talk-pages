/**
 * Imperative hooks the canvas publishes for the chrome that lives OUTSIDE it.
 *
 * The tab bar (a sibling of the canvas, under the header) owns the "＋ 新建框"
 * button, but only the canvas can turn a screen point into flow coordinates and
 * place the box at the viewport centre. Rather than lifting the whole React-Flow
 * instance up, the canvas registers one action here while it is mounted.
 */
export const canvasActions = {
  /** Set by MapCanvas on mount, cleared on unmount. */
  setCreateBox(action: (() => void) | undefined): void {
    createBoxAction = action
  },
  /** Create a box at the centre of the current viewport (no-op before mount). */
  createBox(): void {
    createBoxAction?.()
  },
  /** Set by MapCanvas on mount, cleared on unmount. */
  setFocusCard(action: ((cardId: string) => void) | undefined): void {
    focusCardAction = action
  },
  /** Highlight a card (switching to its page if needed). */
  focusCard(cardId: string): void {
    focusCardAction?.(cardId)
  },
  /** Set by MapOverlay on mount, cleared on unmount. */
  setToast(action: ((message: string) => void) | undefined): void {
    toastAction = action
  },
  /** Show a transient toast inside the map panel. */
  toast(message: string): void {
    toastAction?.(message)
  },
  available(): boolean {
    return createBoxAction !== undefined
  },
}

let createBoxAction: (() => void) | undefined
let focusCardAction: ((cardId: string) => void) | undefined
let toastAction: ((message: string) => void) | undefined
