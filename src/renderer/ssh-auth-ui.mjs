// Built-in SSH credential prompt: one <dialog> per window. Answers are
// read from the DOM at submit, sent once to main, and the inputs plus the
// local copy are wiped immediately — nothing is stored or logged.
export function initSshAuth({ $, api, blocked }) {
  const dlg = $('ssh-auth');
  const form = $('ssh-auth-form');
  const endpointEl = $('ssh-auth-endpoint');
  const instructionEl = $('ssh-auth-instruction');
  const fieldsEl = $('ssh-auth-fields');
  let active = null; // {id, token, inputs: HTMLInputElement[]}

  function clearFields() {
    if (active) {
      for (const input of active.inputs) { input.value = ''; input.remove(); }
      active = null;
    }
    fieldsEl.innerHTML = '';
    endpointEl.textContent = '';
    instructionEl.textContent = '';
  }

  function respond(answers) {
    if (!active) return;
    const { id, token } = active;
    clearFields();
    if (dlg.open) dlg.close();
    const reply = api.replySsh(id, token, answers);
    answers?.fill('');
    reply.then((ok) => {
      if (!ok && answers) return api.replySsh(id, token, null);
      return undefined;
    }).catch(() => {});
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!active || !e.isTrusted) return;
    respond(active.inputs.map((i) => i.value));
  });
  const cancel = (e) => {
    e?.preventDefault?.();
    if (active) respond(null);
  };
  $('ssh-auth-cancel').addEventListener('click', cancel);
  $('ssh-auth-close').addEventListener('click', cancel);
  dlg.addEventListener('cancel', cancel);
  dlg.addEventListener('close', () => {
    if (active) { const { id, token } = active; clearFields(); api.replySsh(id, token, null).catch(() => {}); }
  });

  return {
    show(id, challenge) {
      if (!challenge || typeof challenge.token !== 'string'
        || !Array.isArray(challenge.prompts) || challenge.prompts.length === 0) return;
      if (blocked()) { api.replySsh(id, challenge.token, null).catch(() => {}); return; }
      clearFields();
      const inputs = [];
      for (const p of challenge.prompts.slice(0, 8)) {
        const label = document.createElement('label');
        label.className = 'field';
        const span = document.createElement('span');
        span.textContent = String(p && p.text ? p.text : 'Input').slice(0, 160);
        const input = document.createElement('input');
        input.type = p && p.echo === true ? 'text' : 'password';
        input.autocomplete = 'off';
        input.maxLength = 1024;
        input.spellcheck = false;
        label.append(span, input);
        fieldsEl.appendChild(label);
        inputs.push(input);
      }
      endpointEl.textContent = `Authenticate to ${String(challenge.endpoint || 'the server')}`;
      instructionEl.textContent = String(challenge.instruction || '').slice(0, 512);
      active = { id, token: challenge.token, inputs };
      if (!dlg.open) dlg.showModal();
      inputs[0]?.focus();
    },
    close(id, token = null) {
      if (active && active.id === id && (token === null || active.token === token)) {
        clearFields(); // no reply — main already revoked the prompt
        if (dlg.open) dlg.close();
      }
    },
  };
}
