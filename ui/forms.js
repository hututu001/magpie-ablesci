// Magpie pages allow scripts but not native form submissions. Keep validation and
// the existing submit handlers; clicks and Enter dispatch their JS event directly.
(() => {
  function submit(form, button) {
    if (button?.disabled) return;
    if ((button?.getAttribute('formmethod') || form.getAttribute('method')) === 'dialog') {
      form.closest('dialog')?.close(button?.value || '');
      return;
    }
    if (!form.noValidate && !button?.formNoValidate && !form.reportValidity()) return;
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: button || null }));
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('button,input[type="submit"],input[type="image"]');
    if (!button?.form || !['submit','image'].includes(button.type) || event.defaultPrevented) return;
    event.preventDefault();
    submit(button.form, button);
  });
  document.addEventListener('keydown', event => {
    const input = event.target;
    if (event.key !== 'Enter' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.defaultPrevented || !(input instanceof HTMLInputElement) || !input.form || ['button','submit','reset','checkbox','radio','file','range','color'].includes(input.type)) return;
    const button = Array.from(input.form.elements).find(el => ['submit','image'].includes(el.type));
    if (!button) return;
    event.preventDefault();
    submit(input.form, button);
  });
})();
