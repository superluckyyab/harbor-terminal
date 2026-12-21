// One credential dialog for SSH authentication.
export function initSshAuth({ $, api, blocked }) {
  const dlg = $('ssh-auth');
  const form = $('ssh-auth-form');
  const endpointEl = $('ssh-auth-endpoint');
  const instructionEl = $('ssh-auth-instruction');
  const fieldsEl = $('ssh-auth-fields');
  const oneKeyWrap = $('ssh-auth-onekey-wrap');
  const oneKeySelect = $('ssh-auth-onekey');
  const oneKeyNote = $('ssh-auth-onekey-note');
  const rememberWrap = $('ssh-auth-remember-wrap');
  const rememberCheck = $('ssh-auth-remember');
  let active = null;

  function resetEye(input, button) {
    input.type = 'password';
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', 'Show password');
    button.innerHTML = eyeSvg(false);
  }

  function eyeSvg(visible) {
    return `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M2 10s2.8-5 8-5 8 5 8 5-2.8 5-8 5-8-5-8-5Z" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="10" cy="10" r="2.2" fill="none" stroke="currentColor" stroke-width="1.5"/>${visible ? '<path d="M3 3l14 14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' : ''}</svg>`;
  }

  function clearFields() {
    if (active) {
      for (const input of active.inputs) { input.value = ''; input.type = 'password'; input.remove(); }
      active = null;
    }
    fieldsEl.innerHTML = '';
    fieldsEl.hidden = false;
    oneKeySelect.replaceChildren(new Option('Manual password', ''));
    oneKeySelect.value = '';
    oneKeyWrap.hidden = true;
    oneKeyNote.hidden = true;
    rememberCheck.checked = false;
    rememberWrap.hidden = true;
    endpointEl.textContent = '';
    instructionEl.textContent = '';
  }

  function reply(value) {
    if (!active) return;
    const { id, token } = active;
    const call = api.replySsh(id, token, value);
    clearFields();
    if (dlg.open) dlg.close();
    if (Array.isArray(value)) value.fill('');
    else if (value && typeof value === 'object') {
      value.answers?.fill?.('');
    }
    call.then((ok) => {
      if (!ok && value) {
        return api.replySsh(id, token, null);
      }
      return undefined;
    }).catch(() => {});
  }

  function submit(e) {
    e.preventDefault();
    if (!active || !e.isTrusted) return;
    const remember = rememberCheck.checked;
    if (oneKeySelect.value) {
      reply({ oneKeyId: oneKeySelect.value, remember });
    } else if (active.passwordChoice) {
      reply({ answers: active.inputs.map((input) => input.value), remember });
    } else {
      reply(active.inputs.map((input) => input.value));
    }
  }
  form.addEventListener('submit', submit);

  oneKeySelect.addEventListener('change', () => {
    if (!active) return;
    const usingSaved = Boolean(oneKeySelect.value);
    for (const input of active.inputs) {
      input.value = '';
      input.disabled = usingSaved;
      const eye = input.closest('.device-row')?.querySelector('.auth-eye');
      if (eye) resetEye(input, eye);
      else input.type = 'password';
    }
    fieldsEl.hidden = usingSaved;
    oneKeyNote.hidden = !usingSaved;
  });

  function cancel(e) {
    e?.preventDefault?.();
    if (active) reply(null);
  }
  $('ssh-auth-cancel').addEventListener('click', cancel);
  $('ssh-auth-close').addEventListener('click', cancel);
  dlg.addEventListener('cancel', cancel);
  dlg.addEventListener('close', () => {
    if (dlg.open) return;
    if (active) reply(null);
  });

  function show(id, challenge) {
    if (!challenge || typeof challenge.token !== 'string'
        || !Array.isArray(challenge.prompts) || challenge.prompts.length === 0) return;
    if (blocked()) {
      api.replySsh(id, challenge.token, null).catch(() => {});
      return;
    }
    clearFields();
    const passwordChoice = typeof challenge.passwordUsername === 'string';
    const inputs = [];
    for (const p of challenge.prompts.slice(0, 8)) {
      const label = document.createElement('label');
      label.className = 'field';
      const caption = document.createElement('span');
      caption.textContent = String(p && p.text ? p.text : 'Input').slice(0, 160);
      const input = document.createElement('input');
      input.type = p && p.echo === true ? 'text' : 'password';
      input.autocomplete = 'off';
      input.maxLength = 4096;
      input.spellcheck = false;
      if (input.type === 'password') {
        const row = document.createElement('span');
        row.className = 'device-row auth-secret-row';
        const eye = document.createElement('button');
        eye.type = 'button';
        eye.className = 'pt-btn icon-btn auth-eye';
        eye.addEventListener('click', () => {
          const visible = input.type === 'password';
          input.type = visible ? 'text' : 'password';
          eye.setAttribute('aria-pressed', String(visible));
          eye.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
          eye.innerHTML = eyeSvg(visible);
        });
        resetEye(input, eye);
        row.append(input, eye);
        label.append(caption, row);
      } else label.append(caption, input);
      fieldsEl.appendChild(label);
      inputs.push(input);
    }
    const choices = Array.isArray(challenge.oneKeys) ? challenge.oneKeys : [];
    if (passwordChoice) {
      for (const choice of choices) {
        if (typeof choice?.id === 'string' && typeof choice.name === 'string') {
          oneKeySelect.add(new Option(choice.name, choice.id));
        }
      }
      oneKeyWrap.hidden = false;
      rememberWrap.hidden = false;
      oneKeyNote.textContent = 'This OneKey is reused for password-only automatic reconnects on this tab.';
    }
    endpointEl.textContent = `Authenticate to ${String(challenge.endpoint || 'the server')}`;
    instructionEl.textContent = String(challenge.instruction || '').slice(0, 512);
    active = { id, token: challenge.token, inputs, passwordChoice };
    if (!dlg.open) dlg.showModal();
    inputs[0]?.focus();
  }

  return {
    show,
    close(id, token = null) {
      if (active && active.id === id && (token === null || active.token === token)) {
        clearFields();
        if (dlg.open) dlg.close();
      }
    },
  };
}
