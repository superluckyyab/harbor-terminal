// One credential dialog for SSH authentication.
export function initSshAuth({ $, api, blocked }) {
  const dlg = $('ssh-auth');
  const form = $('ssh-auth-form');
  const endpointEl = $('ssh-auth-endpoint');
  const instructionEl = $('ssh-auth-instruction');
  const fieldsEl = $('ssh-auth-fields');
  const oneKeyWrap = $('ssh-auth-onekey-wrap');
  const oneKeySelect = $('ssh-auth-onekey');
  const rememberWrap = $('ssh-auth-remember-wrap');
  const rememberCheck = $('ssh-auth-remember');
  const identityChoice = '__manual_identity__';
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
      active.usernameInput && (active.usernameInput.value = '');
      active.identityFile = null;
      active.identityName?.remove();
      active.identityButton?.remove();
      active = null;
    }
    fieldsEl.innerHTML = '';
    fieldsEl.hidden = false;
    oneKeySelect.replaceChildren();
    oneKeySelect.value = '';
    oneKeyWrap.hidden = true;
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
    if (oneKeySelect.value === identityChoice) {
      if (!active.usernameInput?.value.trim() || !active.identityFile) return;
      reply({ username: active.usernameInput.value, identityFile: active.identityFile });
    } else if (oneKeySelect.value) {
      reply({ oneKeyId: oneKeySelect.value, remember });
    } else if (active.passwordChoice) {
      if (!active.usernameInput?.value.trim()) return;
      reply({
        username: active.usernameInput.value,
        answers: active.inputs.map((input) => input.value),
        remember,
      });
    } else {
      reply(active.inputs.map((input) => input.value));
    }
  }
  form.addEventListener('submit', submit);

  function syncChoice() {
    if (!active) return;
    const mode = oneKeySelect.value;
    const usingSaved = mode !== '' && mode !== identityChoice;
    const usingIdentity = mode === identityChoice;
    for (const input of active.inputs) {
      input.value = '';
      input.disabled = usingSaved;
      const eye = input.closest('.device-row')?.querySelector('.auth-eye');
      if (eye) resetEye(input, eye);
      else input.type = 'password';
    }
    if (active.usernameInput) {
      active.usernameInput.disabled = usingSaved;
      active.usernameInput.value = usingSaved ? active.defaultUsername : active.usernameInput.value;
    }
    if (active.usernameLabel) active.usernameLabel.hidden = usingSaved;
    active.identityFile = null;
    if (active.identityName) active.identityName.textContent = 'No identity file selected';
    if (active.identityButton) active.identityButton.hidden = !usingIdentity;
    if (active.identityName) active.identityName.hidden = !usingIdentity;
    for (const label of active.answerLabels) label.hidden = usingSaved || usingIdentity;
    fieldsEl.hidden = false;
    rememberWrap.hidden = !active.passwordChoice || usingIdentity;
  }
  oneKeySelect.addEventListener('change', syncChoice);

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
        || !Array.isArray(challenge.prompts)) return;
    const sudo = challenge.logSudo === true;
    const passwordChoice = typeof challenge.passwordUsername === 'string';
    const canChooseIdentity = challenge.identityChoice === true;
    if (!challenge.prompts.length && !passwordChoice && !canChooseIdentity) return;
    if (blocked()) {
      api.replySsh(id, challenge.token, null).catch(() => {});
      return;
    }
    clearFields();
    const inputs = [];
    const answerLabels = [];
    const defaultUsername = String(challenge.username || challenge.passwordUsername || '');
    let usernameInput = null;
    let usernameLabel = null;
    if (passwordChoice || canChooseIdentity) {
      usernameLabel = document.createElement('label');
      usernameLabel.className = 'field';
      const caption = document.createElement('span');
      caption.textContent = 'Username';
      usernameInput = document.createElement('input');
      usernameInput.type = 'text';
      usernameInput.required = true;
      usernameInput.autocomplete = 'username';
      usernameInput.maxLength = 64;
      usernameInput.pattern = '[A-Za-z0-9_][A-Za-z0-9_.\\-]{0,63}';
      usernameInput.spellcheck = false;
      usernameInput.value = defaultUsername;
      usernameInput.readOnly = challenge.usernameChangeAllowed === false;
      usernameInput.setAttribute('aria-label', 'Username');
      usernameLabel.append(caption, usernameInput);
      fieldsEl.appendChild(usernameLabel);
    }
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
      answerLabels.push(label);
    }
    const choices = Array.isArray(challenge.oneKeys) ? challenge.oneKeys : [];
    if (passwordChoice && (choices.length || canChooseIdentity)) {
      const manual = document.createElement('option');
      manual.value = '';
      manual.textContent = 'Manual password';
      oneKeySelect.appendChild(manual);
    }
    if (canChooseIdentity) {
      const identity = document.createElement('option');
      identity.value = identityChoice;
      identity.textContent = 'Manual private key';
      oneKeySelect.appendChild(identity);
    }
    if (passwordChoice) {
      for (const choice of choices) {
        if (typeof choice?.id === 'string' && typeof choice.name === 'string') {
          const option = document.createElement('option');
          option.value = choice.id;
          option.textContent = choice.name;
          oneKeySelect.appendChild(option);
        }
      }
    }
    const identityName = document.createElement('span');
    identityName.className = 'note';
    identityName.textContent = 'No identity file selected';
    identityName.hidden = true;
    const identityButton = document.createElement('button');
    identityButton.type = 'button';
    identityButton.className = 'pt-btn';
    identityButton.textContent = 'Browse…';
    identityButton.hidden = true;
    fieldsEl.append(identityButton, identityName);
    $('ssh-auth-title').textContent = sudo ? 'Log Viewer: sudo' : 'SSH Authentication';
    $('ssh-auth-go').textContent = sudo ? 'Read logs' : 'Connect';
    const endpoint = String(challenge.endpoint || 'the server');
    endpointEl.textContent = sudo ? endpoint : endpoint.replace(/^[^@]+@/, '');
    const instruction = String(challenge.instruction || '');
    instructionEl.textContent = /^Enter your SSH password\.?$/i.test(instruction)
      ? '' : instruction.slice(0, 512);
    instructionEl.hidden = !instructionEl.textContent;
    active = {
      id, token: challenge.token, inputs, passwordChoice, usernameInput, usernameLabel, defaultUsername,
      identityFile: null, identityName, identityButton, answerLabels,
    };
    const state = active;
    identityButton.addEventListener('click', async () => {
      if (active !== state || !dlg.open) return;
      try {
        const result = await api.chooseIdentity();
        if (active !== state || !result || result.canceled || typeof result.path !== 'string') return;
        state.identityFile = result.path;
        state.identityName.textContent = result.path.split(/[\\/]/).pop();
      } catch { /* canceled or unavailable chooser */ }
    });
    usernameInput?.addEventListener('input', () => {
      if (active !== state) return;
      if (oneKeySelect.value && oneKeySelect.value !== identityChoice) {
        oneKeySelect.value = '';
        syncChoice();
      } else if (oneKeySelect.value === identityChoice) {
        state.identityFile = null;
        state.identityName.textContent = 'No identity file selected';
      } else {
        for (const input of inputs) input.value = '';
      }
      for (const option of [...oneKeySelect.options]) {
        if (option.value && option.value !== identityChoice) option.remove();
      }
    });
    const hasMethodPicker = passwordChoice && (choices.length > 0 || canChooseIdentity)
      || (!passwordChoice && canChooseIdentity);
    oneKeyWrap.hidden = !hasMethodPicker;
    if (canChooseIdentity && !passwordChoice) {
      oneKeySelect.value = identityChoice;
    }
    if (hasMethodPicker || passwordChoice) syncChoice();
    if (!dlg.open) dlg.showModal();
    (usernameInput || inputs[0])?.focus();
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
