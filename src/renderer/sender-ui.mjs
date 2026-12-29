// Pure target expansion used by the Sender and directly unit-tested.
// `eligible` is supplied by the caller so renderer session/lock policy stays
// outside this module.
export function resolveSenderTargets({
  records, current, scope, selectedIds = [], eligible, pinned = false,
}) {
  const needsCurrent = pinned || scope === 'current' || scope === 'group';
  if (needsCurrent && (!current || !eligible(current))) {
    throw new Error(pinned
      ? 'Staged target is no longer eligible — clear the draft or re-stage.'
      : 'No eligible live writable target for Sender.');
  }
  if (pinned || scope === 'current') return [current];
  if (scope === 'group') {
    if (!current.group) throw new Error('The current session has no group.');
    const targets = records.filter((t) => t.group === current.group && eligible(t));
    if (!targets.length) throw new Error('No eligible sessions in the current group.');
    return targets;
  }
  if (scope === 'window' || scope === 'all-windows') {
    const targets = records.filter(eligible);
    if (!targets.length) throw new Error('No eligible sessions in this window.');
    return targets;
  }
  if (scope === 'selected') {
    const wanted = new Set(selectedIds);
    const targets = records.filter((t) => wanted.has(t.id) && eligible(t));
    if (!targets.length) throw new Error('Select at least one eligible session.');
    return targets;
  }
  throw new Error('Unknown sender target scope.');
}


// Write one unit to pinned targets one at a time. Cancellation and target
// eligibility are re-checked immediately before every write so a lock,
// dialog, disposal or Stop between awaits can never leak the next write.
export async function writeSenderTargetsSequential(targets, unit, { write, canWrite, signal }) {
  for (const target of targets) {
    if (signal?.aborted) return false;
    if (canWrite && !(await canWrite(target))) return false;
    if (signal?.aborted) return false;
    if ((await write(target, unit)) !== true) return false;
  }
  return true;
}

// Sender editor chrome: memory-only numbered drafts, line-number gutter,
// active-line tracking and synchronized scrolling. Draft payload/state is
// held by the caller on the returned draft objects.

export function installSenderEditor({ input, gutter, draftList, onActivate, onDeactivate, onInput }) {
  const drafts = [{ text: '' }];
  let active = 0;

  const current = () => drafts[active];

  function activeLine() {
    const before = input.value.slice(0, input.selectionStart || 0);
    return before.split('\n').length - 1;
  }

  let renderedLines = 0;
  let renderedActive = -1;

  function renderGutter() {
    const lines = Math.max(1, input.value.split('\n').length);
    const selected = activeLine();
    if (lines !== renderedLines) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < lines; i += 1) {
        const row = document.createElement('div');
        row.textContent = String(i + 1);
        frag.appendChild(row);
      }
      gutter.replaceChildren(frag);
      renderedLines = lines;
      renderedActive = -1;
    }
    if (selected !== renderedActive) {
      if (renderedActive >= 0 && gutter.children[renderedActive]) {
        gutter.children[renderedActive].classList.remove('active');
      }
      if (gutter.children[selected]) gutter.children[selected].classList.add('active');
      renderedActive = selected;
    }
    gutter.scrollTop = input.scrollTop;
  }

  function renderDrafts() {
    const frag = document.createDocumentFragment();
    drafts.forEach((draft, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `sender-draft${index === active ? ' active' : ''}`;
      button.textContent = String(index);
      button.title = `Draft ${index}`;
      button.setAttribute('aria-label', `Sender draft ${index}`);
      button.setAttribute('aria-pressed', String(index === active));
      button.addEventListener('click', () => activate(index));
      frag.appendChild(button);
    });
    draftList.replaceChildren(frag);
  }

  function render() {
    renderGutter();
    renderDrafts();
  }

  function activate(index) {
    if (index === active || index < 0 || index >= drafts.length) return;
    onDeactivate?.(current(), active);
    active = index;
    input.value = current().text;
    input.scrollTop = 0;
    input.scrollLeft = 0;
    onActivate?.(current(), active);
    render();
  }

  function notifyInput() {
    current().text = input.value;
    renderGutter();
    onInput?.(current(), active);
  }

  input.addEventListener('input', notifyInput);
  input.addEventListener('scroll', () => { gutter.scrollTop = input.scrollTop; });
  input.addEventListener('click', renderGutter);
  input.addEventListener('keyup', renderGutter);
  input.addEventListener('select', renderGutter);

  return {
    current,
    activate,
    refresh: render,
    add() {
      onDeactivate?.(current(), active);
      drafts.push({ text: '' });
      active = drafts.length - 1;
      input.value = '';
      onActivate?.(current(), active);
      render();
    },
    remove() {
      if (drafts.length === 1) {
        this.clear();
        return;
      }
      onDeactivate?.(current(), active);
      drafts.splice(active, 1);
      active = Math.max(0, active - 1);
      input.value = current().text;
      onActivate?.(current(), active);
      render();
    },
    clear() {
      current().text = '';
      input.value = '';
      notifyInput();
    },
    reset() {
      drafts.splice(0, drafts.length, { text: '' });
      active = 0;
      input.value = '';
      input.scrollTop = 0;
      input.scrollLeft = 0;
      onActivate?.(current(), active);
      render();
    },
    setCurrentText(text) {
      current().text = text;
      input.value = text;
      input.scrollTop = 0;
      input.scrollLeft = 0;
      input.setSelectionRange(0, 0);
      render();
    },
  };
}
