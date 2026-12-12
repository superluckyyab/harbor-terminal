import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentSentView } from '../../src/renderer/agent-sent-view.mjs';

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.hidden = false;
    this.textContent = '';
    this.title = '';
  }

  set innerHTML(_value) {
    throw new Error('Agent command must not be rendered as HTML');
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  append(...children) {
    this.children.push(...children);
  }
}

const fakeDocument = {
  createElement: (tagName) => new FakeElement(tagName),
};

test('agent sent view starts hidden and renders command text literally', () => {
  const view = createAgentSentView(fakeDocument);
  const [label, command] = view.element.children;

  assert.equal(view.element.hidden, true);
  assert.equal(view.element.attributes.role, 'status');
  assert.equal(view.element.attributes['aria-live'], 'polite');
  assert.equal(view.element.attributes['aria-atomic'], 'true');
  assert.equal(label.textContent, 'Agent sent:');
  assert.equal(command.textContent, '');
  assert.equal(command.title, '');

  const literal = '<img src=x onerror=alert(1)>';
  view.show(literal);
  assert.equal(view.element.hidden, false);
  assert.equal(command.textContent, literal);
  assert.equal(command.title, literal);
  assert.equal(view.element.children.length, 2);

  view.show('next command');
  assert.equal(command.textContent, 'next command');
  assert.equal(command.title, 'next command');
  assert.equal(view.element.children.length, 2);
});

test('agent sent views are independent and clear text, title, and visibility', () => {
  const first = createAgentSentView(fakeDocument);
  const second = createAgentSentView(fakeDocument);
  first.show('first command');
  second.show('second command');

  first.clear();
  assert.equal(first.element.hidden, true);
  assert.equal(first.element.children[1].textContent, '');
  assert.equal(first.element.children[1].title, '');
  assert.equal(second.element.hidden, false);
  assert.equal(second.element.children[1].textContent, 'second command');
  assert.equal(second.element.children[1].title, 'second command');
});
