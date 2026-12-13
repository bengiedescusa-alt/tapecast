// What every dialog on these pages does the same way: it opens over the page,
// keeps Tab inside itself, closes on Escape or a click on the dimmed page, and
// hands the focus back to whatever opened it.

const CONTROLS = 'a[href], button, input, select, textarea';

/** Sets a <dialog> up and returns the function that opens it. */
export function setUpDialog(dialog) {
  let opener = null;

  dialog.addEventListener('click', (event) => event.target === dialog && dialog.close());
  dialog.addEventListener('close', () => opener?.focus());

  // Tab stays inside the dialog: from the last control it goes round to the first.
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const controls = [...dialog.querySelectorAll(CONTROLS)].filter((node) => !node.disabled && node.offsetParent !== null);
    const edge = event.shiftKey ? controls[0] : controls.at(-1);
    if (document.activeElement !== edge) return;
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls[0]).focus();
  });

  return () => {
    opener = document.activeElement;
    dialog.showModal();
  };
}
