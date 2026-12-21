// Terminal assistance stays local to the owning xterm instance.
export function matchingCommands(entries, prefix) {
  if (prefix.trim().length < 2) return [];
  const matches = new Set();
  for (let i = entries.length - 1; i >= 0 && matches.size < 6; i--) {
    if (entries[i].source === 'dsh-result') continue;
    const text = entries[i].label;
    if (text.startsWith(prefix) && text !== prefix && !/[\x00-\x1f\x7f-\x9f]/.test(text)) {
      matches.add(text);
    }
  }
  return [...matches];
}

export function timestampAt(text, offset) {
  for (const match of text.matchAll(/(?<![\w])(\d{10}|\d{13}|\d{16}|\d{19})(?!\w)/g)) {
    if (offset < match.index || offset >= match.index + match[0].length) continue;
    const digits = match[0];
    const date = new Date(Number(digits.slice(0, 13).padEnd(13, '0')));
    const pad = (n) => String(n).padStart(2, '0');
    const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
    const fraction = digits.length > 10 ? '.' + digits.slice(10) : '';
    return day + ' ' + date.toTimeString().slice(0, 8) + fraction + ' ' + date.toTimeString().split(' ')[1];
  }
  return '';
}

// Read actual display cells: a wide character before the number occupies two
// columns and a long timestamp may continue on the next soft-wrapped row.
export function timestampInBuffer(buffer, row, column, cols) {
  const cells = [];
  let offset = -1;
  let start = row;
  while (start > 0 && (row - start) * cols < 20 && buffer.getLine(start)?.isWrapped) start--;
  for (let y = start; y <= row + Math.ceil(20 / cols); y++) {
    const line = buffer.getLine(y);
    if (!line || (y > row && !line.isWrapped)) break;
    for (let x = 0; x < cols; x++) {
      const cell = line.getCell(x);
      if (!cell?.getWidth()) continue;
      if (y === row && x === column) offset = cells.length;
      const chars = cell.getChars();
      cells.push(/^\w$/.test(chars) ? chars : ' ');
    }
  }
  return offset < 0 ? '' : timestampAt(cells.join(''), offset);
}

function position(panel, x, y, rowHeight) {
  const host = panel.parentElement;
  panel.hidden = false;
  panel.style.left = Math.max(0, Math.min(x, host.clientWidth - panel.offsetWidth)) + 'px';
  const below = y + rowHeight + 3;
  panel.style.top = (below + panel.offsetHeight <= host.clientHeight
    ? below : Math.max(0, y - panel.offsetHeight - 3)) + 'px';
}

export function wireTerminalHints(record) {
  const { term, termHost } = record;
  const screen = termHost.querySelector('.xterm-screen');
  const tip = document.createElement('div');
  tip.className = 'timestamp-hint';
  tip.setAttribute('role', 'tooltip');
  const list = document.createElement('div');
  list.className = 'command-hints';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Command history');
  tip.hidden = list.hidden = true;
  termHost.append(tip, list);

  const hideTip = () => { tip.hidden = true; };
  screen.addEventListener('mouseleave', hideTip);
  screen.addEventListener('mousemove', (event) => {
    if (event.buttons || !list.hidden) return hideTip();
    const rect = screen.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const rowHeight = rect.height / term.rows;
    const buffer = term.buffer.active;
    const value = timestampInBuffer(buffer, buffer.viewportY + Math.floor(y / rowHeight),
      Math.floor(x * term.cols / rect.width), term.cols);
    if (!value) return hideTip();
    tip.textContent = value;
    position(tip, x, y, rowHeight);
  });

  let prefix = '';
  let selected = -1;
  let dismissed = '';
  function hide() {
    list.hidden = true;
    prefix = '';
    selected = -1;
    list.replaceChildren();
  }
  function eligible() {
    return !record.disposed && !record.exited && record.sessionReady && !record.syncChannel
      && !record.readOnly && !record.localMode && !record.serialToken
      && document.activeElement === term.textarea && term.buffer.active.type === 'normal'
      && term.buffer.active.viewportY === term.buffer.active.baseY;
  }
  function accept(text) {
    if (eligible() && prefix && record.typedOutline?.echoedPrefix() === prefix && text.startsWith(prefix)) {
      const suffix = text.slice(prefix.length);
      hide();
      term.input(suffix, true);
      dismissed = text;
    } else hide();
  }
  function refresh() {
    hideTip();
    const next = eligible() ? record.typedOutline?.echoedPrefix() : '';
    if (!next || next === dismissed) return hide();
    if (prefix === next) return;
    hide();
    const commands = matchingCommands(record.typedEntries, next);
    if (!commands.length) return;
    prefix = next;
    for (const text of commands) {
      const option = document.createElement('button');
      option.type = 'button';
      option.tabIndex = -1;
      option.setAttribute('role', 'option');
      option.textContent = text;
      option.addEventListener('mousedown', (e) => e.preventDefault());
      option.addEventListener('click', () => accept(text));
      list.appendChild(option);
    }
    const rowHeight = screen.clientHeight / term.rows;
    position(list, term.buffer.active.cursorX * screen.clientWidth / term.cols,
      term.buffer.active.cursorY * rowHeight, rowHeight);
  }
  function handleKey(e) {
    if (e.type !== 'keydown' || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
    if (list.hidden) return false;
    if (e.key === 'Escape') {
      dismissed = prefix;
      hide();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const n = list.children.length;
      if (selected < 0) selected = e.key === 'ArrowDown' ? 0 : n - 1;
      else selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      Array.from(list.children).forEach((node, i) => node.setAttribute('aria-selected', String(i === selected)));
      list.children[selected].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Tab') {
      dismissed = prefix;
      hide();
      return false;
    } else if (e.key === 'Enter' && selected >= 0) {
      accept(list.children[selected].textContent);
    } else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  function reset() {
    dismissed = '';
    hide();
    hideTip();
  }
  term.onWriteParsed(refresh);
  term.onResize(reset);
  term.onScroll(reset);
  term.textarea.addEventListener('blur', reset);
  return { handleKey, reset };
}
