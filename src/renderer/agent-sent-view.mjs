export function createAgentSentView(document) {
  const element = document.createElement('div');
  element.className = 'agent-sent-banner';
  element.hidden = true;
  element.setAttribute('role', 'status');
  element.setAttribute('aria-live', 'polite');
  element.setAttribute('aria-atomic', 'true');

  const label = document.createElement('span');
  label.className = 'agent-sent-label';
  label.textContent = 'Agent sent:';

  const command = document.createElement('span');
  command.className = 'agent-sent-command';
  element.append(label, command);

  return {
    element,
    show(value) {
      const text = String(value ?? '');
      command.textContent = text;
      command.title = text;
      element.hidden = false;
    },
    clear() {
      command.textContent = '';
      command.title = '';
      element.hidden = true;
    },
  };
}
