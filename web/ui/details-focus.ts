/** How the user closed the details: their Close button, or Escape anywhere on the page. */
export type DetailsClose = 'button' | 'escape'

/** Where focus was when the user closed the details. */
export type FocusAtClose = 'nowhere' | 'details' | 'elsewhere'

/**
 * Whether closing the details returns focus to the control that opened them.
 *
 * The Close button is an explicit request to go back, whatever holds focus: WebKit never focuses a
 * clicked button and moves focus to its nearest focusable ancestor instead (on narrow screens, the
 * history tab panel that holds the receipt). Escape returns focus only from the details or from
 * nowhere; anywhere else (a form field, the list) focus stays where the user moved it.
 */
export function returnsFocus(close: DetailsClose, focus: FocusAtClose): boolean {
  if (close === 'button') return true

  return focus !== 'elsewhere'
}
